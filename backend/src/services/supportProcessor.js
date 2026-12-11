const crypto = require("node:crypto");
const prisma = require("../lib/prisma");
const config = require("../config");
const {
  analyzeDocumentEvidence,
  analyzeImageEvidence,
  classifyMessage,
  composeReply,
  sanitizeExternalReply,
} = require("./ai");
const { executeAction, requiresConfirmation } = require("./exotimerClient");
const { getPolicy } = require("./supportPolicies");
const { sendNewMessageNotification } = require("./pushNotifications");
const { findOrCreateSupportCase, pickCompetitionId } = require("./supportCases");
const { downloadMedia } = require("./waba");
const outbox = require("./whatsappOutbox");
const replyJobs = require("./replyJobs");
const { normalizeDorsalReferences, normalizeDorsal } = require("../utils/dorsal");
const { isVideoFinishEvidence } = require("../utils/videoFinish");
const { canonicalizeResultInput, compactAction, applyAthleteReviewPolicy, requestedChangeAlreadySatisfied } = require("./athleteReview");
const { normalizePhone } = require("../utils/phone");
const startListAccess = require("./startListWhatsappAccess");
const {
  isWhatsappUserId,
  normalizeWhatsappRecipient,
  normalizeWhatsappUserId,
  whatsappConversationRecipient,
} = require("../utils/whatsapp");

const runningConversationReplies = new Map();
const processorStartedAt = new Date();

async function findOrCreateConversation({
  phone,
  whatsappUserId,
  displayName,
  channel = "WHATSAPP",
  userType,
  touchLastMessageAt = true,
}) {
  const stableUserId =
    channel === "WHATSAPP"
      ? normalizeWhatsappUserId(whatsappUserId)
      : "";
  const address =
    channel === "WHATSAPP" ? normalizeWhatsappRecipient(phone) : phone;
  if (!address && !stableUserId) {
    throw new Error("La conversacion no tiene un identificador de remitente valido.");
  }

  let existing = stableUserId
    ? await prisma.conversation.findUnique({
        where: {
          channel_whatsappUserId: {
            channel,
            whatsappUserId: stableUserId,
          },
        },
      })
    : null;
  let conversationPhone = address || stableUserId;

  if (!existing && address) {
    existing = await prisma.conversation.findUnique({
      where: { channel_phone: { channel, phone: address } },
    });
    if (
      existing?.whatsappUserId &&
      stableUserId &&
      existing.whatsappUserId !== stableUserId
    ) {
      existing = null;
      conversationPhone = stableUserId;
    }
  }

  if (!existing) {
    try {
      return await prisma.conversation.create({
        data: {
          channel,
          phone: conversationPhone,
          whatsappUserId: stableUserId || undefined,
          displayName,
          userType: userType || undefined,
          lastMessageAt: new Date(),
        },
      });
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      existing = stableUserId
        ? await prisma.conversation.findUnique({
            where: {
              channel_whatsappUserId: {
                channel,
                whatsappUserId: stableUserId,
              },
            },
          })
        : null;
      if (!existing) {
        existing = await prisma.conversation.findUnique({
          where: { channel_phone: { channel, phone: conversationPhone } },
        });
      }
      if (!existing) throw error;
    }
  }

  return prisma.conversation.update({
    where: { id: existing.id },
    data: {
      displayName: displayName || undefined,
      whatsappUserId:
        stableUserId && !existing.whatsappUserId
          ? stableUserId
          : undefined,
      userType:
        channel === "EXOTIMER" && userType === "SYSTEM_USER"
          ? "SYSTEM_USER"
          : existing.userType === "UNKNOWN" && userType
            ? userType
            : undefined,
      lastMessageAt: touchLastMessageAt ? new Date() : undefined,
    },
  });
}

function buildExotimerContextText(message, conversation) {
  if (!message || conversation?.channel !== "EXOTIMER") return "";
  const context = message.rawPayload?.context || {};
  const items = [
    message.competitionId ? `competitionId=${message.competitionId}` : "",
    context.page ? `page=${context.page}` : "",
    context.section ? `section=${context.section}` : "",
  ].filter(Boolean);

  return items.length ? `Contexto ExoTimer: ${items.join(", ")}.` : "";
}

function buildExotimerConversationPhone({ competitionId, userId }) {
  return `exotimer:${competitionId}:${String(userId || "unknown").trim() || "unknown"}`;
}

function normalizeExotimerUserType(userRole) {
  const role = String(userRole || "").toUpperCase();
  if (role === "SYSTEM_USER") return "SYSTEM_USER";
  if (["ADMIN", "SUPER_ADMIN", "STAFF", "ORGANIZER", "TIMER"].includes(role)) return "SYSTEM_USER";
  return "SYSTEM_USER";
}

function compactMessage(message) {
  return {
    id: message.id,
    direction: message.direction,
    content: message.content,
    contentType: message.contentType,
    competitionId: message.competitionId,
    supportCaseId: message.supportCaseId,
    deliveryStatus: message.deliveryStatus,
    mediaAnalysis: message.mediaAnalysis,
    timestamp: message.timestamp,
  };
}

function mergeActionInput(previousInput = {}, nextInput = {}) {
  const identityKeys = [
    "inscriptionId",
    "inscription_id",
    "inscriptionReference",
    "reference",
    "codigoInscripcion",
    "codigo",
    "pk",
    "document",
    "dni",
    "identityDocument",
    "email",
    "expectedEmail",
    "phone",
    "telefono",
    "celular",
    "participantName",
    "athleteName",
  ];
  const normalizeIdentity = (value) =>
    String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9@]+/gi, "")
      .toLowerCase();
  const identityChanged = identityKeys.some(
    (key) =>
      nextInput[key] != null &&
      previousInput[key] != null &&
      normalizeIdentity(nextInput[key]) !== normalizeIdentity(previousInput[key])
  );
  const previousCompetition = pickCompetitionId(previousInput);
  const nextCompetition = pickCompetitionId(nextInput);
  const competitionChanged = previousCompetition && nextCompetition && String(previousCompetition) !== String(nextCompetition);
  const previousDorsal = normalizeDorsalValue(previousInput.dorsal || previousInput.bib);
  const nextDorsal = normalizeDorsalValue(nextInput.dorsal || nextInput.bib);
  const resultChanged = previousDorsal && nextDorsal && previousDorsal !== nextDorsal &&
    nextDorsal !== normalizeDorsalValue(previousInput.newDorsal);
  const safePrevious = competitionChanged ? {} : resultChanged
    ? Object.fromEntries(Object.entries(previousInput).filter(([key]) => ["competitionId", "competition_id", "competitionName", "eventDate"].includes(key)))
    : identityChanged
    ? Object.fromEntries(
        Object.entries(previousInput).filter(
          ([key]) => !identityKeys.includes(key)
        )
      )
    : previousInput;
  const merged = {
    ...safePrevious,
    ...nextInput,
  };
  if (nextInput.competitionId || nextInput.competition_id || nextInput.competition) {
    delete merged.missingFields;
  }

  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined && value !== null && value !== "")
  );
}

function stableActionValue(value) {
  if (Array.isArray(value)) return value.map(stableActionValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter(
          (key) =>
            ![
              "confirmed",
              "forceRetry",
              "missingFields",
              "policy",
              "_idempotencyKey",
            ].includes(key)
        )
        .sort()
        .map((key) => [key, stableActionValue(value[key])])
    );
  }
  return value;
}

function actionIdempotencyKey(actionName, input = {}) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        actionName,
        input: stableActionValue(input),
      })
    )
    .digest("hex")
    .slice(0, 32);
}

const IDEMPOTENT_ACTIONS = new Set([
  "EXOTIMER_RECOVER_RESULT_BIB_CHIP",
  "EXOTIMER_RECOVER_MISSING_RESULT",
  "EXOTIMER_CREATE_RESULT_CORRECTION_CASE",
  "EXOTIMER_VALIDATE_PAYMENT_EVIDENCE",
  "EXOTIMER_UPDATE_INSCRIPTION_EMAIL",
  "EXOTIMER_UPDATE_INSCRIPTION_EVENT_CATEGORY",
  "EXOTIMER_RESEND_INSCRIPTION_CONFIRMATION",
  "EXOTIMER_SEND_INSCRIPTION_CONFIRMATION_WHATSAPP",
  "EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA",
  "EXOTIMER_UPDATE_RESULT_DORSAL",
  "EXOTIMER_UPDATE_RESULT_EVENT_CATEGORY",
  "EXOTIMER_CREATE_MANUAL_RAW",
  "EXOTIMER_EDIT_RESULT_TIME",
  "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION",
]);

function storedActionOutput(actionName, input = {}, result) {
  if (Array.isArray(result)) {
    const endpointByAction = {
      EXOTIMER_GET_TICKETS: "/registration/api/v1/tickets/",
      EXOTIMER_GET_RESULTS: "/timing/api/v1/results/admin/",
      EXOTIMER_GET_COMPETITION_EVENTS: "/catalog/api/v1/events/",
    };
    const endpoint = endpointByAction[actionName];
    return {
      ...(endpoint
        ? {
            request: {
              method: "GET",
              endpoint,
              params: {
                competition_id:
                  result[0]?.competition_id ||
                  input.competitionId ||
                  input.competition_id ||
                  null,
              },
            },
          }
        : {}),
      response: { count: result.length },
      data: result,
    };
  }
  if (
    result &&
    typeof result === "object" &&
    !result.request &&
    result.lookup?.request
  ) {
    return {
      ...result,
      request: result.lookup.request,
    };
  }
  return result;
}

function isUnverifiedTimeCorrection(classification = {}, actionResult = null) {
  return Boolean(
    classification.action ===
      "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION" &&
      actionResult?.created &&
      actionResult?.verification?.verified !== true
  );
}

function enforceVerifiedActionReply({ reply, classification, actionResult }) {
  if (!isUnverifiedTimeCorrection(classification, actionResult)) return reply;

  const requestedTime =
    actionResult?.changed?.requestedOfficialTime ||
    actionResult?.changed?.computedTimeCurrent ||
    classification?.actionInput?.requestedValue ||
    null;
  const observedTime = actionResult?.verification?.officialTime || null;
  const comparison = [
    requestedTime ? `tiempo solicitado ${requestedTime}` : null,
    observedTime ? `tiempo observado ${observedTime}` : null,
  ]
    .filter(Boolean)
    .join(" y ");

  return [
    "La correccion se proceso, pero la verificacion final del resultado no coincide todavia.",
    comparison ? `La lectura posterior muestra ${comparison}.` : null,
    "El caso quedo pendiente de revision humana y no necesitas enviar mas evidencia por ahora.",
  ]
    .filter(Boolean)
    .join(" ");
}

function planComparableValue(plan) {
  if (!plan || typeof plan !== "object") return null;
  return stableActionValue({
    ...plan,
    fingerprint: undefined,
    readyToApply: undefined,
    missingFields: undefined,
    warnings: undefined,
    duplicates: undefined,
  });
}

function competitionPlanOverrides(plan = {}) {
  const competition = plan.competition || {};
  const planName = (value) =>
    value && typeof value === "object" ? value.name : value;
  const startTime =
    String(competition.startAt || "").match(/T(\d{2}:\d{2})/)?.[1] || null;
  const endTime =
    String(competition.endAt || "").match(/T(\d{2}:\d{2})/)?.[1] || null;
  return Object.fromEntries(
    Object.entries({
      competitionName: competition.name,
      eventDate: competition.date,
      startTime,
      endTime,
      venueName: competition.venueName,
      country: planName(competition.country),
      city: planName(competition.city),
      sport: planName(competition.sport),
      organizer: planName(competition.organizer),
      status: competition.status,
      visibility: competition.visibility,
      website: competition.website,
      registrationDeadline: competition.registrationDeadline,
      events: plan.events,
      tickets: plan.tickets,
      payment: plan.payment,
      format: plan.rules?.format,
      workoutOrder: plan.rules?.workoutOrder,
      waveSize: plan.rules?.waveSize,
      rulesSummary: plan.rules?.notes,
      bannerMessageId: plan.media?.bannerMessageId,
      basesMessageId: plan.media?.basesMessageId,
    }).filter(([, value]) => value !== undefined && value !== null)
  );
}

async function prepareCompetitionSetupClassification(
  conversation,
  classification
) {
  if (
    ![
      "EXOTIMER_PREVIEW_COMPETITION_SETUP",
      "EXOTIMER_APPLY_COMPETITION_SETUP",
    ].includes(classification.action)
  ) {
    return classification;
  }

  const recentPreviews = await prisma.supportAction.findMany({
    where: {
      conversationId: conversation.id,
      name: "EXOTIMER_PREVIEW_COMPETITION_SETUP",
      status: "EXECUTED",
    },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, output: true },
  });
  const lastPreview = recentPreviews.find(
    (action) => action.output?.plan
  )?.output?.plan;
  const lastReadyPlan = recentPreviews.find(
    (action) =>
      action.output?.readyToApply === true &&
      action.output?.plan?.readyToApply === true
  )?.output?.plan;
  const proposedPlan = classification.actionInput?.plan;

  if (classification.action === "EXOTIMER_APPLY_COMPETITION_SETUP") {
    const proposedMatchesStored =
      !proposedPlan ||
      (lastReadyPlan &&
        JSON.stringify(planComparableValue(proposedPlan)) ===
          JSON.stringify(planComparableValue(lastReadyPlan)));
    if (lastReadyPlan && proposedMatchesStored) {
      return {
        ...classification,
        actionInput: {
          ...(classification.actionInput || {}),
          plan: lastReadyPlan,
          confirmed: true,
        },
      };
    }

    return {
      ...classification,
      action: "EXOTIMER_PREVIEW_COMPETITION_SETUP",
      needsHuman: false,
      actionInput: {
        ...(classification.actionInput || {}),
        ...(proposedPlan ? competitionPlanOverrides(proposedPlan) : {}),
        ...(lastPreview ? { plan: lastPreview } : {}),
        confirmed: false,
      },
      summary: `${classification.summary || ""} Se regenerara un preview real antes de aplicar cambios.`.trim(),
    };
  }

  if (!proposedPlan) return classification;
  const proposedMatchesStored =
    lastPreview &&
    JSON.stringify(planComparableValue(proposedPlan)) ===
      JSON.stringify(planComparableValue(lastPreview));
  if (proposedMatchesStored) return classification;

  return {
    ...classification,
    actionInput: {
      ...(classification.actionInput || {}),
      ...competitionPlanOverrides(proposedPlan),
      ...(lastPreview ? { plan: lastPreview } : { plan: undefined }),
    },
  };
}

function mergeClassificationWithConversation(classification, conversation) {
  const previous = conversation.classification || {};
  const previousInput = previous.actionInput || {};
  const nextInput = classification.actionInput || {};
  if (isVideoFinishEvidence(nextInput)) {
    return {
      ...classification,
      actionInput: normalizeDorsalReferences(nextInput),
    };
  }
  const mergedInput = mergeActionInput(previousInput, nextInput);
  const hasPreviousContext = previous.userType && previous.userType !== "UNKNOWN";

  if (classification.userType === "UNKNOWN" && hasPreviousContext) {
    return {
      ...classification,
      userType: previous.userType,
      confidence: Math.max(classification.confidence || 0, 0.7),
      intent: classification.intent === "unknown" ? previous.intent || classification.intent : classification.intent,
      summary: classification.summary || previous.summary,
      action: classification.action || previous.action || null,
      actionInput: normalizeDorsalReferences(mergedInput),
      needsHuman: classification.needsHuman || previous.needsHuman || false,
    };
  }

  return {
    ...classification,
    actionInput: normalizeDorsalReferences(mergedInput),
  };
}

function actionNeedsCompetitionId(actionName) {
  return [
    "EXOTIMER_GET_COMPETITION_EVENTS",
    "EXOTIMER_GET_TICKETS",
    "EXOTIMER_GET_INSCRIPTION",
    "EXOTIMER_GET_INSCRIPTION_BY_REFERENCE_OR_DOCUMENT",
    "EXOTIMER_VALIDATE_PAYMENT_EVIDENCE",
    "EXOTIMER_UPDATE_INSCRIPTION_EMAIL",
    "EXOTIMER_UPDATE_INSCRIPTION_EVENT_CATEGORY",
    "EXOTIMER_RESEND_INSCRIPTION_CONFIRMATION",
    "EXOTIMER_SEND_INSCRIPTION_CONFIRMATION_WHATSAPP",
    "EXOTIMER_GET_RESULTS",
    "EXOTIMER_CHECK_VIDEO_FINISH_AVAILABILITY",
    "EXOTIMER_VALIDATE_VIDEO_FINISH_FINDING",
    "EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA",
    "EXOTIMER_UPDATE_RESULT_DORSAL",
    "EXOTIMER_UPDATE_RESULT_EVENT_CATEGORY",
    "EXOTIMER_VALIDATE_PRE_RACE",
    "EXOTIMER_GET_RAWS",
    "EXOTIMER_CREATE_MANUAL_RAW",
    "EXOTIMER_UPDATE_START_TIME",
    "EXOTIMER_UPDATE_EVENT_TICKET",
    "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION",
  ].includes(actionName);
}

async function resolveCompetitionForAction(userType, classification) {
  const input = classification.actionInput || {};
  if (!classification.action || !actionNeedsCompetitionId(classification.action)) {
    return { classification, contextActionResult: null, contextActionError: null };
  }

  if (input.competitionId || input.competition_id || input.competition) {
    return { classification, contextActionResult: null, contextActionError: null };
  }

  const competitionName = input.competitionName || input.name || input.query;
  if (!competitionName) {
    return { classification, contextActionResult: null, contextActionError: null };
  }

  try {
    const result = await executeAction(userType, "EXOTIMER_FIND_COMPETITION", { competitionName }, { allowByPolicy: true });
    if (!result?.match?.id) {
      return { classification, contextActionResult: result, contextActionError: null };
    }

    return {
      classification: {
        ...classification,
        actionInput: {
          ...input,
          competitionId: result.match.id,
          competitionName: result.match.name || competitionName,
        },
      },
      contextActionResult: {
        action: "EXOTIMER_FIND_COMPETITION",
        result,
      },
      contextActionError: null,
    };
  } catch (error) {
    return { classification, contextActionResult: null, contextActionError: error.message };
  }
}

function hasMinimumCorrectionContext(input = {}) {
  const hasCompetition = Boolean(input.competitionId || input.competition_id || input.competitionName);
  const hasPerson = Boolean(input.dorsal || input.bib || input.athleteName || input.name);
  return hasCompetition && hasPerson;
}

function missingFieldsForAction(actionName, input = {}) {
  const missing = [];
  if (actionName === 'EXOTIMER_RECOVER_RESULT_BIB_CHIP') {
    return ['competitionId', 'resultId', 'registrationId', 'newDorsal', 'athleteName'].filter(key => !input[key]);
  }
  if (actionName === 'EXOTIMER_RECOVER_MISSING_RESULT') {
    return ['competitionId', 'registrationId', 'newDorsal', 'athleteName'].filter(key => !input[key]);
  }
  const hasCompetition = Boolean(input.competitionId || input.competition_id || input.competition);
  const hasCompetitionName = Boolean(input.competitionName || input.name || input.query);
  const resultUpdateActions = [
    "EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA",
    "EXOTIMER_UPDATE_RESULT_DORSAL",
    "EXOTIMER_UPDATE_RESULT_EVENT_CATEGORY",
  ];

  if (actionNeedsCompetitionId(actionName) && !hasCompetition) {
    missing.push(hasCompetitionName ? "competitionId_resolved_from_name" : "competitionName");
  }

  if (actionName === "EXOTIMER_GET_INSCRIPTION" && !(input.dorsal || input.bib)) {
    missing.push("dorsal");
  }

  if (actionName === "EXOTIMER_CHECK_VIDEO_FINISH_AVAILABILITY") {
    const hasApproximateTime = Boolean(
      input.approximateTime ||
        input.estimatedTime ||
        input.videoFinishEstimatedTime ||
        input.horaAproximada ||
        input.finishClock
    );
    if (!hasApproximateTime) missing.push("approximateTime");
  }

  if (actionName === "EXOTIMER_VALIDATE_VIDEO_FINISH_FINDING") {
    const hasResultReference = Boolean(
      input.resultId || input.result_id || input.dorsal || input.bib
    );
    if (!hasResultReference) missing.push("dorsal_or_resultId");
    if (!(input.participantName || input.athleteName)) {
      missing.push("participantName");
    }
    if (!(input.videoFinishDistance || input.declaredDistance || input.distance)) {
      missing.push("distance");
    }
    if (
      !(
        input.videoFinishCameraTimestamp ||
        input.cameraTimestamp ||
        input.evidenceFinishDateTime
      )
    ) {
      missing.push("cameraTimestamp");
    }
    if (!(input.videoFinishVisualDetail || input.visualDetail || input.detail)) {
      missing.push("visualDetail");
    }
  }

  if (
    [
      "EXOTIMER_GET_INSCRIPTION_BY_REFERENCE_OR_DOCUMENT",
      "EXOTIMER_VALIDATE_PAYMENT_EVIDENCE",
      "EXOTIMER_UPDATE_INSCRIPTION_EMAIL",
      "EXOTIMER_UPDATE_INSCRIPTION_EVENT_CATEGORY",
      "EXOTIMER_RESEND_INSCRIPTION_CONFIRMATION",
      "EXOTIMER_SEND_INSCRIPTION_CONFIRMATION_WHATSAPP",
    ].includes(actionName)
  ) {
    const hasLookupReference = Boolean(
      input.inscriptionId ||
        input.inscription_id ||
        input.inscriptionReference ||
        input.reference ||
        input.codigoInscripcion ||
        input.codigo ||
        input.pk ||
        input.document ||
        input.dni ||
        input.identityDocument ||
        input.email ||
        input.expectedEmail ||
        input.correctEmail ||
        input.requestedEmail ||
        input.phone ||
        input.telefono ||
        input.celular ||
        input.participantName ||
        input.athleteName ||
        input.name
    );
    if (!hasLookupReference) missing.push("inscription_reference_or_document");

    if (actionName === "EXOTIMER_UPDATE_INSCRIPTION_EMAIL") {
      const hasNewEmail = Boolean(input.newEmail || input.correctEmail || input.requestedEmail || input.email);
      if (!hasNewEmail) missing.push("newEmail");
    }

    if (actionName === "EXOTIMER_UPDATE_INSCRIPTION_EVENT_CATEGORY") {
      const hasInscriptionEventPatch = Boolean(
        input.newDistance ||
          input.distanceNew ||
          input.distancia ||
          input.requestedDistance ||
          input.newGender ||
          input.genderNew ||
          input.genero ||
          input.requestedGender ||
          input.newCategory ||
          input.categoryNew ||
          input.categoria ||
          input.requestedCategory ||
          input.requestedValue ||
          input.newValue
      );
      if (!hasInscriptionEventPatch) missing.push("distance_gender_or_category");
    }
  }

  if (resultUpdateActions.includes(actionName)) {
    const hasResultReference = Boolean(
      input.resultId ||
        input.result_id ||
        input.id ||
        input.dorsal ||
        input.bib ||
        input.currentDorsal ||
        input.oldDorsal ||
        input.previousDorsal
    );
    if (!hasResultReference) missing.push("dorsal_or_resultId");

    if (actionName === "EXOTIMER_UPDATE_RESULT_DORSAL") {
      const hasNewDorsal = Boolean(input.newDorsal || input.dorsalNew || input.correctDorsal || input.requestedValue || input.newValue);
      if (!hasNewDorsal) missing.push("newDorsal");
    }

    if (actionName === "EXOTIMER_UPDATE_RESULT_EVENT_CATEGORY") {
      const hasEventPatch = Boolean(
        input.newDistance ||
          input.distanceNew ||
          input.evento_distancia ||
          input.newGender ||
          input.genderNew ||
          input.genero ||
          input.newCategory ||
          input.categoryNew ||
          input.categoria ||
          input.requestedValue ||
          input.newValue
      );
      if (!hasEventPatch) missing.push("distance_gender_or_category");
    }

    if (actionName === "EXOTIMER_UPDATE_RESULT_PARTICIPANT_DATA") {
      const hasParticipantPatch = Boolean(
        input.participantName ||
          input.athleteName ||
          input.nameNew ||
          input.firstName ||
          input.participantLastname ||
          input.lastnameNew ||
          input.lastName ||
          input.lastname ||
          input.requestedValue ||
          input.newValue
      );
      if (!hasParticipantPatch) missing.push("participantData");
    }
  }

  if (actionName === "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION") {
    const hasResultReference = Boolean(
      input.resultId ||
        input.result_id ||
        input.id ||
        input.dorsal ||
        input.bib ||
        input.currentDorsal ||
        input.oldDorsal ||
        input.previousDorsal
    );
    const hasEvidenceFinishTime = Boolean(
      input.evidenceFinishDateTime ||
        input.evidenceMetaDateTime ||
        input.evidenceFinishTime ||
        input.evidenceMetaTime ||
        input.horaMeta ||
        input.metaTime ||
        input.finishTime ||
        ((input.activityStartDateTime || input.activityStartTime) && (input.gpsElapsedTime || input.evidenceElapsedTime || input.requestedValue)) ||
        (input.trustAthleteEvidence === true && (input.gpsElapsedTime || input.evidenceElapsedTime || input.requestedValue)) ||
        (String(input.evidencePolicy || input.policyMode || "").toUpperCase() === "TRUST_ATHLETE_EVIDENCE" &&
          (input.gpsElapsedTime || input.evidenceElapsedTime || input.requestedValue))
    );
    if (!hasResultReference) missing.push("dorsal_or_resultId");
    if (!hasEvidenceFinishTime) missing.push("evidenceFinishTime");
    if (isVideoFinishEvidence(input)) {
      if (!(input.participantName || input.athleteName)) {
        missing.push("participantName");
      }
      if (!(input.videoFinishDistance || input.declaredDistance || input.distance)) {
        missing.push("distance");
      }
      if (!(input.videoFinishVisualDetail || input.visualDetail || input.detail)) {
        missing.push("visualDetail");
      }
    }
  }

  if (
    [
      "EXOTIMER_APPLY_COMPETITION_SETUP",
      "EXOTIMER_CREATE_COMPETITION_FROM_BASES",
      "EXOTIMER_CREATE_COMPETITION_FROM_CHAT",
    ].includes(actionName) &&
    !input.plan?.readyToApply
  ) {
    const extracted = input.mediaAnalysis?.extracted || input.imageAnalysis?.extracted || {};
    const hasName = Boolean(input.competitionName || input.eventName || input.name || extracted.competitionName || extracted.eventName || extracted.name);
    const hasDate = Boolean(input.date || input.eventDate || input.competitionDate || extracted.eventDate || extracted.date || extracted.competitionDate);
    const hasCity = Boolean(input.city || input.cityName || extracted.city || extracted.cityName);
    const hasDistances = Boolean(
      input.distances ||
        input.distanceOptions ||
        input.distance ||
        input.distancia ||
        extracted.distances ||
        extracted.distanceOptions ||
        extracted.distance
    );

    if (!hasName) missing.push("competitionName");
    if (!hasDate) missing.push("eventDate");
    if (!hasCity) missing.push("city");
    if (!hasDistances) missing.push("distances");
  }

  return missing;
}

function isResultFollowUpMessage(text = "", classification = {}) {
  const normalized = String(`${text} ${classification.intent || ""} ${classification.summary || ""}`)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return /(novedad|seguimiento|estado|avance|respuesta|ya.*revis|sigue|actualiz|mi caso|requesta|reclamo)/.test(normalized);
}

function normalizeDuration(value) {
  const match = String(value || "").trim().match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const seconds = match[3] === undefined
    ? Number(match[1]) * 60 + Number(match[2])
    : Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  return [hours, minutes, remainingSeconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function formatOfficialMilliseconds(value) {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const totalSeconds = Math.round(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function pickResultOfficialTime(result = {}) {
  const direct = [
    result.tiempo_oficial,
    result.officialTime,
    result.official_time,
    result.time,
    result.tiempo,
    result.document?.time_TOTAL,
    result.display_document?.time_TOTAL,
  ]
    .map(normalizeDuration)
    .find(Boolean);
  return direct || formatOfficialMilliseconds(result.official_time_ms);
}

function pickResultFinishTime(result = {}) {
  return (
    result.hora_meta ||
    result.finishTime ||
    result.finish_time ||
    result.finish_at ||
    result.metaTime ||
    null
  );
}

function summarizeResultForClosure(result = {}) {
  const participant = result.participant || {};
  const event = result.event || {};
  const category = event.category || {};
  return {
    resultId: result.id || result.result_id || result.resultId,
    dorsal: result.dorsal ?? result.bib,
    chip: result.chip,
    athleteName:
      participant.name ||
      participant.first_name ||
      result.participantName ||
      result.athleteName ||
      result.participant_display_name ||
      result.name ||
      null,
    athleteLastname:
      participant.lastname ||
      participant.last_name ||
      result.participantLastname ||
      result.lastname ||
      null,
    distance:
      event.name ||
      result.event_name ||
      result.evento_distancia ||
      result.salida ||
      result.distance ||
      null,
    gender: category.genre || category.gender_rule || result.genero || result.gender || null,
    category: category.name || result.category_name || result.categoria || result.category || null,
    officialTime: pickResultOfficialTime(result),
    finishTime: pickResultFinishTime(result),
    state: result.state || null,
  };
}

function resultHasPublishedTime(result = {}) {
  const officialTime = pickResultOfficialTime(result);
  if (officialTime) return true;
  const state = String(result.state || result.status || "").toLowerCase();
  return Boolean(
    pickResultFinishTime(result) &&
      ["finalizado", "finished", "completed"].includes(state)
  );
}

function uniqueStrings(values = []) {
  return [...new Set(values.filter((value) => value !== undefined && value !== null && String(value).trim()).map((value) => String(value).trim()))];
}

function normalizeDorsalValue(value) {
  return normalizeDorsalReferences({ dorsal: value }).dorsal || null;
}

function findResultByDorsals(rows, dorsals) {
  const targets = new Set(dorsals.map(normalizeDorsalValue).filter(Boolean).map(String));
  return rows.find((row) => {
    const rowDorsal = normalizeDorsalValue(row.dorsal ?? row.bib);
    const rowChip = normalizeDorsalValue(row.chip);
    return [rowDorsal, rowChip].some((value) => value && targets.has(String(value)));
  });
}

function isMissingResultClaim(text = "", classification = {}) {
  const input = classification.actionInput || {};
  const normalized = String(
    [
      text,
      classification.intent,
      classification.summary,
      input.requestedCorrection,
      input.caseType,
      input.currentValue,
    ]
      .filter(Boolean)
      .join(" ")
  )
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  return /crear participante|participante nuevo|crear (?:un )?resultado|no (?:me )?(?:aparece|sale|figura)|resultado (?:no|sin)|sin (?:resultado|tiempo)|tiempo (?:no|sin).*(?:public|registr|apare|sal)/.test(
    normalized
  );
}

function shouldPromoteTrustedTimeCorrection(classification, result) {
  if (classification.action !== "EXOTIMER_CREATE_RESULT_CORRECTION_CASE") return false;
  if (resultHasPublishedTime(result)) return false;

  const input = classification.actionInput || {};
  const trustEnabled =
    input.trustAthleteEvidence === true ||
    input.TRUST_ATHLETE_EVIDENCE === true ||
    String(input.evidencePolicy || input.policyMode || "").toUpperCase() ===
      "TRUST_ATHLETE_EVIDENCE";
  const hasStructuredClaim = Boolean(
    (input.competitionId || input.competition_id || input.competition) &&
      (input.dorsal || input.bib || input.currentDorsal) &&
      (input.athleteName || input.participantName)
  );
  const hasElapsedTime = Boolean(
    normalizeDuration(
      input.gpsElapsedTime ||
        input.evidenceElapsedTime ||
        input.requestedValue
    )
  );
  const evidenceText = String(
    [input.evidenceSummary, input.evidence, classification.summary]
      .filter(Boolean)
      .join(" ")
  ).toLowerCase();
  const hasObjectiveEvidence =
    Boolean(input.hasStrongEvidence) ||
    /(gps|adidas|garmin|strava|reloj|actividad|distancia|captura|imagen|foto)/.test(
      evidenceText
    );

  return trustEnabled && hasStructuredClaim && hasElapsedTime && hasObjectiveEvidence;
}

async function inspectAthleteResultPreflight({
  supportCase,
  classification,
  text,
  userType,
  execute = executeAction,
}) {
  const input = classification.actionInput || {};
  if (classification.userType !== "ATHLETE" && userType !== "ATHLETE") {
    return { classification, audit: null, resolution: null, promoted: false };
  }
  if (classification.action !== "EXOTIMER_CREATE_RESULT_CORRECTION_CASE") {
    return { classification, audit: null, resolution: null, promoted: false };
  }

  const competitionId = input.competitionId || input.competition_id || supportCase?.competitionId;
  const dorsals = uniqueStrings([
    input.dorsal,
    input.bib,
    input.currentDorsal,
    input.oldDorsal,
    input.previousDorsal,
    ...(Array.isArray(input.detectedDorsals) ? input.detectedDorsals : []),
  ]);
  const requestedDorsals = uniqueStrings([input.newDorsal, input.dorsalNew, input.correctDorsal, input.requestedDorsal]);
  if (!competitionId || (!dorsals.length && !requestedDorsals.length)) {
    return { classification, audit: null, resolution: null, promoted: false };
  }

  const lookupDorsals = uniqueStrings([...requestedDorsals, ...dorsals]);
  const lookupDorsal = lookupDorsals[0];
  const list = await execute(
    userType,
    "EXOTIMER_GET_RESULTS",
    {
      competitionId,
      dorsal: lookupDorsal,
      detectedDorsals: lookupDorsals,
    },
    { allowByPolicy: true }
  );
  const rows = Array.isArray(list) ? list : list?.results || list?.data || [];
  const currentResult = findResultByDorsals(rows, dorsals);
  const requestedResult = findResultByDorsals(rows, requestedDorsals);
  const result = requestedResult || currentResult;
  const baseAudit = {
    type: "RESULT_PREFLIGHT",
    request: {
      method: "GET",
      endpoint: "/timing/api/v1/results/admin/",
      params: {
        competition_id: Number(competitionId),
        dorsals: lookupDorsals.map(String),
      },
    },
    response: {
      found: Boolean(result),
      matches: rows.length,
      result: result ? summarizeResultForClosure(result) : null,
    },
  };
  if (!result) {
    return {
      classification,
      audit: baseAudit,
      resolution: null,
      promoted: false,
    };
  }

  const resultId = result.id || result.result_id || result.resultId;
  let detail = result;
  if (resultId) {
    try {
      detail = await execute(
        userType,
        "EXOTIMER_GET_RESULT_DETAIL",
        { resultId },
        { allowByPolicy: true }
      );
    } catch {
      detail = result;
    }
  }

  const summary = summarizeResultForClosure(detail);
  const enrichedAudit = {
    ...baseAudit,
    response: {
      ...baseAudit.response,
      result: summary,
    },
  };
  const enrichedInput = {
    ...input,
    resultId: summary.resultId || resultId,
    currentValue: summary.officialTime || input.currentValue || null,
    currentOfficialTime: summary.officialTime || null,
    currentState: summary.state,
  };
  const claimText = String([text, input.requestedCorrection, input.targetField, classification.intent].filter(Boolean).join(" "))
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const claimsIncorrectTime = /modificar.{0,40}tiempo|tiempo.{0,40}(incorrect|error|difer|menor)|corregir.{0,30}tiempo/.test(claimText) ||
    Boolean(input.gpsElapsedTime || input.evidenceElapsedTime || normalizeDuration(input.requestedValue));
  const declaredName = String(input.athleteName || input.participantName || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/).filter(t => t.length > 2);
  const resultName = String(`${summary.athleteName || ''} ${summary.athleteLastname || ''}`).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/);
  const identityMismatch = declaredName.length > 0 && new Set(declaredName.filter(t => resultName.includes(t))).size < 2;
  const otherClaim = /dorsal de otra|chip de otra|atribuci|titular|quien corrio|a quien corresponde|(?:modificar|corregir|cambiar).{0,25}(?:nombre|apellido|categoria|genero|distancia)/.test(claimText) ||
    /nombre|apellido|categoria|genero|distancia|datos personales/.test(String(input.targetField || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
  // Publication proves a result exists, not that its ownership or other requested changes are correct.
  if (classification.remainingRequests?.length || identityMismatch || otherClaim ||
      (classification.needsHuman && Array.isArray(classification.remainingRequests))) {
    return { classification: { ...classification, actionInput: enrichedInput },
      audit: { ...enrichedAudit, response: { ...enrichedAudit.response, decision: 'REQUEST_STILL_PENDING' } },
      resolution: null, promoted: false };
  }
  // A published time answers "missing result", not "this time is wrong".
  if (resultHasPublishedTime(detail) && claimsIncorrectTime) {
    return { classification: { ...classification, action: null, needsHuman: false, actionInput: enrichedInput },
      audit: enrichedAudit, resolution: null, promoted: false };
  }

  if (
    shouldPromoteTrustedTimeCorrection(
      { ...classification, actionInput: enrichedInput },
      detail
    )
  ) {
    return {
      classification: {
        ...classification,
        action: "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION",
        actionInput: enrichedInput,
        needsHuman: false,
        summary: `${classification.summary} El preflight encontro el resultado sin tiempo y habilito la correccion con evidencia acumulada.`,
      },
      audit: {
        ...enrichedAudit,
        response: {
          ...enrichedAudit.response,
          decision: "promote_time_evidence_correction",
        },
      },
      resolution: null,
      promoted: true,
    };
  }

  if (
    !resultHasPublishedTime(detail) ||
    (!isResultFollowUpMessage(text, classification) &&
      !isMissingResultClaim(text, classification))
  ) {
    return {
      classification: {
        ...classification,
        actionInput: enrichedInput,
      },
      audit: enrichedAudit,
      resolution: null,
      promoted: false,
    };
  }

  const requestedDorsal = requestedDorsals[0] || null;
  const actualDorsal = summary.dorsal != null ? String(summary.dorsal) : null;
  const hasPendingDorsalChange = Boolean(requestedDorsal && actualDorsal && requestedDorsal !== actualDorsal);
  const resolutionType = hasPendingDorsalChange ? "RESULT_TIME_UPDATED_DORSAL_PENDING" : "RESULT_ALREADY_UPDATED";

  return {
    classification: {
      ...classification,
      action: null,
      actionInput: enrichedInput,
      needsHuman: hasPendingDorsalChange,
      summary: hasPendingDorsalChange
        ? `${classification.summary} El tiempo ya figura actualizado en el sistema de resultados, pero queda pendiente revisar el cambio de dorsal.`
        : `${classification.summary} El resultado ya figura actualizado en el sistema de resultados.`,
    },
    audit: {
      ...enrichedAudit,
      response: {
        ...enrichedAudit.response,
        decision: resolutionType,
      },
    },
    resolution: {
      type: resolutionType,
      action: "EXOTIMER_GET_RESULT_DETAIL",
      checkedAt: new Date().toISOString(),
      competitionId: String(competitionId),
      requestedDorsal,
      pendingDorsalChange: hasPendingDorsalChange
        ? {
            requestedDorsal,
            actualDorsal,
          }
        : null,
      result: summary,
    },
    promoted: false,
  };
}

async function persistResultPreflight({
  conversation,
  supportCase,
  triggerMessage,
  userType,
  preflight,
}) {
  if (preflight.audit) {
    await prisma.supportAction.create({
      data: {
        conversationId: conversation.id,
        supportCaseId: supportCase?.id || null,
        messageId: triggerMessage.id,
        userType,
        name: "EXOTIMER_GET_RESULTS",
        status: "EXECUTED",
        input: {
          source: "automatic_result_preflight",
          ...preflight.audit.request,
        },
        output: preflight.audit,
      },
    });
  }

  const resolution = preflight.resolution;
  if (!resolution || preflight.classification.remainingRequests?.length) return;
  const hasPendingDorsalChange = Boolean(resolution.pendingDorsalChange);
  const requestedDorsal = resolution.requestedDorsal;
  const actualDorsal = resolution.result?.dorsal;

  if (supportCase?.id) {
    await prisma.supportCase.update({
      where: { id: supportCase.id },
      data: {
        status: hasPendingDorsalChange ? "WAITING_HUMAN" : "RESOLVED",
        summary: hasPendingDorsalChange
          ? `${supportCase.summary || ""} Tiempo verificado en el sistema de resultados; queda pendiente validar cambio de dorsal ${actualDorsal} -> ${requestedDorsal}.`.trim()
          : `${supportCase.summary || ""} Resultado verificado como actualizado en el sistema de resultados.`.trim(),
        lastMessageAt: new Date(),
      },
    });
  }

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      status: hasPendingDorsalChange ? "WAITING_HUMAN" : "RESOLVED",
    },
  });
}

function buildImageAnalysisText(mediaAnalysis) {
  if (!mediaAnalysis) return "";
  const extracted = mediaAnalysis.extracted || {};
  const extractedText = Object.entries(extracted)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  const visibleText = Array.isArray(mediaAnalysis.visibleText) && mediaAnalysis.visibleText.length
    ? `Textos visibles: ${mediaAnalysis.visibleText.join(" | ")}.`
    : "";
  return [
    mediaAnalysis.summary ? `Analisis de imagen: ${mediaAnalysis.summary}.` : "",
    visibleText,
    extractedText ? `Datos extraidos: ${extractedText}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function buildProcessableText({ text, mediaAnalysis }) {
  return [text, buildImageAnalysisText(mediaAnalysis)].filter(Boolean).join("\n\n");
}

function inboundProcessableText(message) {
  return buildProcessableText({
    text: message.content,
    mediaAnalysis: message.mediaAnalysis,
  });
}

function buildCombinedProcessableText(messages) {
  return messages
    .filter((message) => message.direction === "INBOUND")
    .map((message) => inboundProcessableText(message))
    .filter(Boolean)
    .join("\n\n---\n\n");
}

async function findPendingInboundMessages(conversationId) {
  const lastOutbound = await prisma.message.findFirst({
    where: { conversationId, direction: "OUTBOUND" },
    orderBy: { timestamp: "desc" },
    select: { timestamp: true, createdAt: true },
  });

  const candidates = await prisma.message.findMany({
    omit: { mediaData: true },
    where: {
      conversationId,
      direction: "INBOUND",
    },
    orderBy: { timestamp: "desc" },
    take: 50,
  });
  const pending = [...candidates]
    .reverse()
    .filter((message) => {
      if (startListAccess.isStartListMessage(message)) return false;
      if (message.aiMetadata?.debounceProcessedAt) return false;
      if (!lastOutbound) return true;
      if (message.timestamp > lastOutbound.timestamp) return true;
      return message.createdAt >= processorStartedAt;
    });

  return pending;
}

function scheduleConversationProcessing(conversationId) {
  return replyJobs.enqueue(conversationId);
}

async function processInboundText(args) {
  return processInboundMessage({
    ...args,
    type: "text",
  });
}

async function loadAthleteResultContext(input) {
  const rows = input.resultId ? [] : await executeAction("ATHLETE", "EXOTIMER_GET_RESULTS", input, { allowByPolicy: true });
  const resultId = input.resultId || (Array.isArray(rows) && rows.length === 1 ? rows[0].id : null);
  const detail = resultId ? await executeAction("ATHLETE", "EXOTIMER_GET_RESULT_DETAIL", { resultId }, { allowByPolicy: true }) : null;
  return {
    checkedAt: new Date().toISOString(), competitionId: pickCompetitionId(input),
    result: detail ? summarizeResultForClosure(detail) : null, matches: detail ? 1 : rows.length,
    timing: detail ? { configs: detail.event?.configs?.map(c => ({ type_salidas: c.type_salidas, salidas: c.salidas })),
      start_at: detail.event?.start_at, assignments: detail.raws_asigments } : null,
  };
}

async function processConversationReply(conversationId, { replay = false, preview = false, sendReply = true } = {}) {
  if (runningConversationReplies.has(conversationId)) return runningConversationReplies.get(conversationId);
  const job = runConversationReply(conversationId, { replay, preview, sendReply })
    .finally(() => runningConversationReplies.delete(conversationId));
  runningConversationReplies.set(conversationId, job);
  return job;
}

async function runConversationReply(conversationId, options) {
  const { enabled, openAuthorization, withOperatorAuthorization } = require('./timingOperatorContext');
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
  return require('./supportAgentsApi').withConversationEngine(conversation, async () => {
  if (conversation?.channel !== 'EXOTIMER') return runConversationReplyWithContext(conversationId, options);
  const message = await prisma.message.findFirst({ where: { conversationId, direction: 'INBOUND' }, orderBy: { id: 'desc' } });
  const payload = message?.rawPayload || {};
  if (!enabled() && !payload.operatorAuthorization) return runConversationReplyWithContext(conversationId, options);
  let actor;
  try { actor = openAuthorization(payload.operatorAuthorization, { competitionId: message?.competitionId,
    userId: payload.userId, secret: config.security.exotimerApiKey }); }
  catch { actor = { expiresAt: 0 }; } // Fail in the operator reply, never fall back to the service account or endlessly retry the queue.
  return withOperatorAuthorization(actor, () => runConversationReplyWithContext(conversationId, options));
  });
}

async function runConversationReplyWithContext(conversationId, { replay, preview, sendReply }) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
  });
  if (!conversation) return null;

  const isWhatsapp = conversation.channel === "WHATSAPP";
  const isExotimer = conversation.channel === "EXOTIMER";
  const trustedSystemUser = isExotimer;

  const timer = isWhatsapp
    ? await prisma.timerContact.findFirst({
        where: { phone: conversation.phone, active: true },
      })
    : null;

  const pendingInboundMessages = (replay
    ? await prisma.message.findMany({ where: { conversationId, direction: "INBOUND" }, orderBy: { timestamp: "desc" }, take: 1 })
    : await findPendingInboundMessages(conversation.id)).filter(message => !startListAccess.isStartListMessage(message));
  if (!pendingInboundMessages.length) return null;

  const cloudConversation = require('./codexConversation');
  if (!preview && cloudConversation.enabled() && require('./supportAgentsApi').provider() === 'codex_cloud' && !cloudConversation.current()) {
    return cloudConversation.withConversation({ conversationId, messageId: pendingInboundMessages[pendingInboundMessages.length - 1].id },
      () => runConversationReplyWithContext(conversationId, { replay, preview, sendReply }));
  }

  const triggerMessage = pendingInboundMessages[pendingInboundMessages.length - 1];
  const cloudFlow = cloudConversation.current();
  const cloudVideoFinish = require('./supportAgentsApi').provider() === 'codex_cloud' &&
    require('./supportAgentsApi').enabled();
  if (cloudFlow && cloudFlow.messageId !== triggerMessage.id) throw Object.assign(new Error('El lote cambio antes de iniciar; reintentar.'), { code: 'codex_batch_changed' });
  // Media belongs to the same durable conversation, not a separate webhook-time model call.
  if (!preview) await require('./codexMedia').analyzePending(pendingInboundMessages, {
    db: prisma, analyzeImageEvidence, analyzeDocumentEvidence,
    conversationContext: { previousUserType: conversation.userType, previousClassification: conversation.classification },
  });

  const recentMessages = await prisma.message.findMany({
    omit: { mediaData: true },
    where: { conversationId: conversation.id },
    orderBy: { timestamp: "desc" },
    take: 60,
  });
  const actionHistory = (await prisma.supportAction.findMany({
    where: { conversationId }, orderBy: { id: "desc" }, take: 30,
  })).reverse().map(compactAction);
  const history = recentMessages.filter(message => !startListAccess.isStartListMessage(message)).reverse().map(compactMessage);
  const contextText = buildExotimerContextText(triggerMessage, conversation);
  const processableText = [contextText, buildCombinedProcessableText(pendingInboundMessages),
    cloudFlow?.step ? `Continuacion interna del mismo pedido. Ya se completaron ${cloudFlow.step} pasos; consulta las acciones verificadas y atiende solamente solicitudes restantes. No vuelvas a ejecutar lo resuelto ni conviertas una pregunta en autorizacion.` : '',
  ].filter(Boolean).join("\n\n");
  if (require('./timingOperatorContext').currentOperator()) {
    if (preview) return { conversationId, preview: true, operator: true };
    return require('./timingOperator').runOperatorReply({ conversation, triggerMessage,
      pendingInboundMessages, history, text: buildCombinedProcessableText(pendingInboundMessages), sendReply, replay });
  }
  let resultContext = null;
  const previousInput = canonicalizeResultInput(conversation.classification?.actionInput || {}, actionHistory);
  if (conversation.userType === "ATHLETE" && pickCompetitionId(previousInput) &&
      (previousInput.dorsal || previousInput.currentDorsal || previousInput.resultId) &&
      !/INSCRIPTION|PAYMENT/.test(conversation.classification?.action || "")) {
    resultContext = await loadAthleteResultContext(previousInput).catch(error => ({ error: error.message, verified: false }));
  }

  let classification = await classifyMessage({
    text: processableText,
    forcedTimer: Boolean(timer),
    previousClassification: conversation.classification,
    previousUserType: conversation.userType,
    conversationStatus: conversation.status,
    history,
    channel: conversation.channel,
    trustedSystemUser,
    actionHistory,
    resultContext,
  });
  classification = mergeClassificationWithConversation(classification, conversation);
  if (trustedSystemUser) {
    classification = {
      ...classification,
      userType: "SYSTEM_USER",
      confidence: Math.max(classification.confidence || 0, 0.95),
    };
  }
  classification = {
    ...classification,
    actionInput: normalizeDorsalReferences(classification.actionInput || {}),
  };
  classification = await prepareCompetitionSetupClassification(
    conversation,
    classification
  );
  if (classification.actionInput?.confirmed === true) {
    classification = {
      ...classification,
      needsHuman: false,
    };
  }

  const userType = trustedSystemUser ? "SYSTEM_USER" : timer ? "TIMER" : classification.userType;
  const contextResolution = await resolveCompetitionForAction(userType, classification);
  classification = contextResolution.classification;
  classification.actionInput = canonicalizeResultInput(classification.actionInput, actionHistory, classification.action);
  const athleteInput = classification.actionInput || {};
  if (userType === "ATHLETE" && pickCompetitionId(athleteInput) &&
      (athleteInput.resultId || athleteInput.dorsal || athleteInput.currentDorsal) &&
      !(resultContext?.result && String(resultContext.competitionId) === String(pickCompetitionId(athleteInput)) &&
        (String(resultContext.result.resultId) === String(athleteInput.resultId) || String(resultContext.result.dorsal) === String(athleteInput.dorsal || athleteInput.currentDorsal))) &&
      !/INSCRIPTION|PAYMENT/.test(classification.action || "")) {
    try {
      resultContext = await loadAthleteResultContext(athleteInput);
      if (!isVideoFinishEvidence(athleteInput) && !['agents_api', 'codex_cloud'].includes(classification.agentAudit?.provider)) {
        const reviewed = await classifyMessage({ text: processableText, forcedTimer: false,
          previousClassification: classification, previousUserType: userType, conversationStatus: conversation.status,
          history, channel: conversation.channel, actionHistory, resultContext });
        classification = mergeClassificationWithConversation(reviewed, { classification });
        classification.actionInput = canonicalizeResultInput(classification.actionInput, actionHistory, classification.action);
      }
    } catch (error) {
      resultContext = { error: error.message, verified: false };
    }
  }

  if (!isVideoFinishEvidence(classification.actionInput)) {
    classification = applyAthleteReviewPolicy(classification, resultContext, history, actionHistory);
  }
  const missingFields = missingFieldsForAction(classification.action, classification.actionInput);
  if (missingFields.length) {
    classification = {
      ...classification,
      action: null,
      needsHuman: false,
      actionInput: {
        ...(classification.actionInput || {}),
        missingFields,
      },
      summary: `${classification.summary} Faltan datos para ejecutar la accion automatica.`,
    };
  } else if (classification.actionInput?.missingFields) {
    const { missingFields: _missingFields, ...actionInput } = classification.actionInput;
    classification = {
      ...classification,
      actionInput,
    };
  }

  if (
    classification.action === "EXOTIMER_CREATE_RESULT_CORRECTION_CASE" &&
    !hasMinimumCorrectionContext(classification.actionInput)
  ) {
    classification = {
      ...classification,
      action: null,
      needsHuman: false,
      summary: `${classification.summary} Faltan datos minimos para registrar el caso.`,
    };
  }

  if (preview) return { conversationId, classification, resultContext, actionHistory, preview: true };

  let supportCase = replay && triggerMessage.supportCaseId
    ? await prisma.supportCase.findUnique({ where: { id: triggerMessage.supportCaseId } })
    : null;
  if (supportCase && pickCompetitionId(classification.actionInput) &&
      String(supportCase.competitionId) !== String(pickCompetitionId(classification.actionInput))) {
    throw new Error("El reproceso cambio de competencia; revisa el contexto antes de ejecutar.");
  }
  if (!supportCase) supportCase = await findOrCreateSupportCase({
    conversationId: conversation.id,
    userType,
    classification,
    timestamp: triggerMessage.timestamp,
  });
  if (replay && supportCase) supportCase = await prisma.supportCase.update({
    where: { id: supportCase.id }, data: { classification, summary: classification.summary, userType },
  });
  const competitionId = supportCase?.competitionId || pickCompetitionId(classification.actionInput) || (isExotimer ? triggerMessage.competitionId : null);

  if (!replay && (supportCase || competitionId)) {
    await prisma.message.updateMany({
      where: { id: { in: pendingInboundMessages.map((message) => message.id) } },
      data: {
        supportCaseId: supportCase?.id || null,
        competitionId,
      },
    });
  }

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      userType,
      confidence: classification.confidence,
      classification,
      status: classification.needsHuman ? "WAITING_HUMAN" : "OPEN",
      ...(!replay ? { lastMessageAt: triggerMessage.timestamp } : {}),
    },
  });

  let actionResult = null;
  let actionError = null;
  let actionPending = null;
  let contextActionResult = { ...(contextResolution.contextActionResult || {}), resultContext, actionHistory,
    ...(classification.agentAudit ? { agentResearch: classification.agentAudit.observations } : {}) };
  let contextActionError = contextResolution.contextActionError;

  try {
    const preflight = await inspectAthleteResultPreflight({
      supportCase,
      classification,
      text: processableText,
      userType,
    });
    classification = preflight.classification;
    await persistResultPreflight({
      conversation,
      supportCase,
      triggerMessage,
      userType,
      preflight,
    });
    if (preflight.audit || preflight.resolution) {
      contextActionResult = {
        ...(contextActionResult || {}),
        resultPreflight: preflight.audit,
        ...(preflight.resolution
          ? { followUpResolution: preflight.resolution }
          : {}),
      };
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          classification,
          status:
            preflight.resolution && !preflight.resolution.pendingDorsalChange
              ? "RESOLVED"
              : classification.needsHuman
                ? "WAITING_HUMAN"
                : "OPEN",
        },
      });
    }
  } catch (error) {
    contextActionError = error.message;
  }

  if (classification.action) {
    const policy = await getPolicy(userType, classification.action);
    const idempotencyKey = actionIdempotencyKey(
      classification.action,
      classification.actionInput || {}
    );
    const duplicateAction =
      cloudFlow ? await prisma.supportAction.findFirst({ where: {
        conversationId: conversation.id, messageId: triggerMessage.id, name: classification.action,
        input: { path: ['_idempotencyKey'], equals: idempotencyKey },
      }, orderBy: { id: 'asc' } }) :
      IDEMPOTENT_ACTIONS.has(classification.action) &&
      classification.actionInput?.forceRetry !== true && !replay
        ? await prisma.supportAction.findFirst({
            where: {
              conversationId: conversation.id,
              name: classification.action,
              status: { in: ["EXECUTED", "FAILED"] },
              createdAt: {
                gte: new Date(Date.now() - 10 * 60 * 1000),
              },
              input: {
                path: ["_idempotencyKey"],
                equals: idempotencyKey,
              },
            },
            orderBy: { createdAt: "desc" },
          })
        : null;
    const action = await prisma.supportAction.create({
      data: {
        conversationId: conversation.id,
        supportCaseId: supportCase?.id || null,
        messageId: triggerMessage.id,
        userType,
        name: classification.action,
        input: {
          ...(classification.actionInput || {}),
          _idempotencyKey: idempotencyKey,
          policy: {
            enabled: policy.enabled,
            requiresHuman: policy.requiresHuman,
            source: policy.source,
          },
        },
      },
    });

    const actionInput = {
      ...classification.actionInput,
      source: isExotimer ? "exotimer" : "whatsapp",
      phone: isWhatsappUserId(conversation.phone)
        ? classification.actionInput?.phone
        : conversation.phone,
      whatsappUserId: conversation.whatsappUserId || undefined,
      conversationId: conversation.id,
      message: processableText,
      messageId: triggerMessage.id,
      mediaAnalysis: triggerMessage.mediaAnalysis || null,
      mediaContentType: triggerMessage.contentType,
      mediaMimeType: triggerMessage.mediaMimeType || null,
      mediaFilename: triggerMessage.mediaFilename || null,
    };

    if (duplicateAction?.status === "EXECUTED") {
      actionResult = {
        ...(duplicateAction.output || {}),
        idempotentReplay: true,
        reusedFromActionId: duplicateAction.id,
      };
      await prisma.supportAction.update({
        where: { id: action.id },
        data: {
          status: "SKIPPED",
          output: actionResult,
          error: `Accion equivalente reutilizada desde actionId ${duplicateAction.id}.`,
        },
      });
    } else if (duplicateAction && (cloudFlow || duplicateAction.status === "FAILED")) {
      actionError =
        duplicateAction.error ||
        "La misma accion fallo recientemente y no se reintento automaticamente.";
      await prisma.supportAction.update({
        where: { id: action.id },
        data: {
          status: "SKIPPED",
          error: `${actionError} Reintento omitido desde actionId ${duplicateAction.id}.`,
        },
      });
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: "WAITING_HUMAN" },
      });
    } else if (!trustedSystemUser && !policy.enabled) {
      actionPending = {
        actionId: action.id,
        action: classification.action,
        reason: "disabled_by_support_policy",
      };
      await prisma.supportAction.update({
        where: { id: action.id },
        data: { status: "SKIPPED", error: "Accion deshabilitada por configuracion." },
      });
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: "WAITING_HUMAN" },
      });
    } else if (!trustedSystemUser && (policy.requiresHuman || requiresConfirmation(classification.action)) && !classification.actionInput?.confirmed) {
      actionPending = {
        actionId: action.id,
        action: classification.action,
        reason: "requires_human_confirmation",
      };
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: "WAITING_HUMAN" },
      });
    } else {
      try {
        await cloudFlow?.assertLease();
        if (classification.action === "EXOTIMER_SEND_INSCRIPTION_CONFIRMATION_WHATSAPP" && isWhatsapp) {
          actionInput.whatsappTo = whatsappConversationRecipient(conversation);
        }
        actionResult = await executeAction(userType, classification.action, actionInput, {
          allowByPolicy: true,
        });

        const verificationFailed = isUnverifiedTimeCorrection(
          classification,
          actionResult
        );

        await prisma.supportAction.update({
          where: { id: action.id },
          data: {
            status: verificationFailed ? "FAILED" : "EXECUTED",
            output: storedActionOutput(
              classification.action,
              actionInput,
              actionResult
            ),
            error: verificationFailed
              ? "La escritura se ejecuto, pero la verificacion posterior no coincide con el tiempo solicitado."
              : null,
          },
        });
        if (
          classification.action ===
            "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION" &&
          actionResult?.verification?.verified && !cloudVideoFinish
        ) {
          await Promise.all([
            prisma.conversation.update({
              where: { id: conversation.id },
              data: { status: classification.remainingRequests?.length ? "OPEN" : "RESOLVED" },
            }),
            supportCase?.id
              ? prisma.supportCase.update({
                  where: { id: supportCase.id },
                  data: {
                    status: classification.remainingRequests?.length ? "OPEN" : "RESOLVED",
                    summary: `${supportCase.summary || classification.summary || ""} Tiempo corregido y verificado automaticamente con evidencia acumulada.`.trim(),
                    lastMessageAt: new Date(),
                  },
                })
              : Promise.resolve(),
          ]);
        } else if (
          classification.action ===
            "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION" &&
          actionResult?.created && !actionResult?.verification?.verified
        ) {
          await prisma.conversation.update({
            where: { id: conversation.id },
            data: { status: "WAITING_HUMAN" },
          });
        }
        if (
          classification.action === "EXOTIMER_PREVIEW_COMPETITION_SETUP" &&
          actionResult?.plan
        ) {
          classification = {
            ...classification,
            actionInput: {
              ...(classification.actionInput || {}),
              plan: actionResult.plan,
            },
          };
          await prisma.conversation.update({
            where: { id: conversation.id },
            data: { classification },
          });
        }
      } catch (error) {
        if (['RECOVERY_BUSY', 'RECOVERY_PUBLICATION_PENDING'].includes(error.code)) {
          await prisma.supportAction.update({ where: { id: action.id },
            data: { status: 'SKIPPED', error: `${error.code}: reintento de verificacion en cola.`,
              ...(error.recoveryCheckpoint ? { output: error.recoveryCheckpoint } : {}) } });
          throw error;
        }
        actionError = error.message;
        await prisma.supportAction.update({
          where: { id: action.id },
          data: { status: "FAILED", error: actionError },
        });
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: { status: "WAITING_HUMAN" },
        });
      }
    }
  }

  if (cloudFlow && classification.action) cloudFlow.receipts.push({ action: classification.action,
    actionResult, actionError, actionPending, supportCaseId: supportCase?.id });
  if (cloudConversation.canContinue({ classification, actionResult, actionError, actionPending,
    key: classification.action ? actionIdempotencyKey(classification.action, classification.actionInput) : null })) {
    cloudFlow.step++;
    return runConversationReplyWithContext(conversationId, { replay, preview, sendReply });
  }
  if (cloudFlow) contextActionResult = { ...contextActionResult, flowReceipts: cloudFlow.receipts,
    stepLimitReached: cloudFlow.step >= 3, instruction: 'Responde una sola vez sobre todas las solicitudes del lote. Solo confirma cambios con recibos verificados; explicita pendientes. No afirmes que esta respuesta ya fue entregada.' };

  const vfResolution = require('./videoFinishResolution');
  const candidateFinding = cloudVideoFinish ? vfResolution.findingInHistory(processableText, history) : null;
  const videoFinding = candidateFinding &&
    String(candidateFinding.competitionId) === String(classification.actionInput?.competitionId) &&
    normalizeDorsal(candidateFinding.dorsal) === normalizeDorsal(classification.actionInput?.dorsal || classification.actionInput?.currentDorsal) &&
    (!classification.actionInput?.targetField || /^(tiempo|time)$/i.test(classification.actionInput.targetField)) &&
    [null, undefined, 'EXOTIMER_GET_RESULTS', 'EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION'].includes(classification.action) ? candidateFinding : null;
  const videoResolution = videoFinding ? await vfResolution.verifyResolution({ classification, finding: videoFinding,
    resultContext, actionResult, actionError, actionPending }) : null;
  if (videoResolution) {
    classification.resolutionAudit = videoResolution;
    contextActionResult = { ...contextActionResult, videoFinishResolution: videoResolution };
    if (!videoResolution.verified) {
      classification.remainingRequests = [...new Set([...(classification.remainingRequests || []), 'Verificar llegada solicitada y publicacion vigente.'])];
      contextActionError = 'La lectura final no confirma simultaneamente la llegada solicitada y su publicacion. No afirmes que el pedido quedo resuelto.';
    }
  }

  let reply = await composeReply({
    userType,
    text: processableText,
    classification,
    actionResult,
    actionError,
    actionPending,
    contextActionResult,
    contextActionError,
    history,
    channel: conversation.channel,
  });
  reply = enforceVerifiedActionReply({
    reply,
    classification,
    actionResult,
  });
  reply = sanitizeExternalReply(reply, conversation.channel);

  let outbound = null;
  if (sendReply) await prisma.$transaction(async tx => {
    await cloudFlow?.assertLease();
    outbound = await tx.message.create({
      data: {
        conversationId: conversation.id,
        supportCaseId: supportCase?.id || null,
        competitionId: competitionId || null,
        direction: "OUTBOUND",
        phone: conversation.phone,
        whatsappUserId: conversation.whatsappUserId || null,
        content: reply,
        ...(isWhatsapp ? { deliveryStatus: "QUEUED", nextSendAt: new Date() } : {}),
        aiMetadata: {
          classification,
          actionResult,
          actionError,
          actionPending,
          contextActionResult,
          contextActionError,
          source: isExotimer ? "exotimer" : "whatsapp",
        },
        timestamp: new Date(),
      },
    });
    if (!replay) for (const message of pendingInboundMessages) await tx.message.update({
      where: { id: message.id }, data: { aiMetadata: { ...(message.aiMetadata || {}),
        debounceProcessedAt: new Date().toISOString(), debounceBatchLastMessageId: triggerMessage.id } },
    });
  });
  if (isWhatsapp && outbound) {
    // Transport retries use this saved response, never repeat the ExoTimer action.
    await outbox.deliver(outbound.id).catch(() => console.error("Respuesta guardada pendiente de entrega.", { messageId: outbound.id }));
  }
  if (cloudFlow && outbound) await cloudConversation.checkpointMessages(triggerMessage.id);

  const verifiedMutation = !actionError && !actionPending && actionResult?.verification &&
    (classification.action === "EXOTIMER_APPLY_RESULT_TIME_EVIDENCE_CORRECTION"
      ? actionResult.verification.verified
      : /^EXOTIMER_UPDATE_RESULT_/.test(classification.action || "") ||
        (['EXOTIMER_RECOVER_RESULT_BIB_CHIP', 'EXOTIMER_RECOVER_MISSING_RESULT'].includes(classification.action) &&
          actionResult.verification.verified === true && actionResult.verification.publicVerified === true));
  const mayClose = !actionError && !actionPending && !classification.needsHuman && !classification.remainingRequests?.length;
  const resolved = mayClose && (videoFinding ? videoResolution?.verified === true :
    ((verifiedMutation && Array.isArray(classification.remainingRequests) && classification.remainingRequests.length === 0) ||
      requestedChangeAlreadySatisfied(classification, resultContext, actionHistory)));
  if (resolved) {
    await prisma.conversation.update({ where: { id: conversationId }, data: { status: "RESOLVED" } });
    if (supportCase) await prisma.supportCase.update({ where: { id: supportCase.id }, data: { status: "RESOLVED" } });
  } else if (supportCase) {
    const current = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { status: true } });
    if (current.status === 'RESOLVED' && !mayClose) {
      current.status = classification.needsHuman ? 'WAITING_HUMAN' : 'OPEN';
      await prisma.conversation.update({ where: { id: conversationId }, data: { status: current.status } });
    }
    await prisma.supportCase.update({ where: { id: supportCase.id }, data: {
      status: current.status === "WAITING_HUMAN" ? "WAITING_HUMAN" : current.status === "RESOLVED" ? "RESOLVED" : !classification.action || classification.remainingRequests?.length ? "WAITING_CLARIFICATION" : "OPEN",
    } });
  }

  return {
    duplicated: false,
    conversationId: conversation.id,
    supportCaseId: supportCase?.id || null,
    inboundMessageId: triggerMessage.id,
    processedInboundMessageIds: pendingInboundMessages.map((message) => message.id),
    userType,
    reply,
    classification,
    actionResult,
    actionError,
    contextActionResult,
  };
}

async function processInboundMessage({
  waId,
  from,
  whatsappUserId,
  text = "",
  timestamp,
  rawPayload,
  displayName,
  type = "text",
  media,
  startListVerified = false,
  startListAuthorization = null,
}) {
  let stableUserId = normalizeWhatsappUserId(whatsappUserId);
  let phone = normalizeWhatsappRecipient(from || stableUserId);
  if (startListAuthorization?.mode === "registered_timer") {
    const timer = await startListAccess.findActiveTimer(prisma, from);
    if (!timer) return { handled: true, denied: true };
    phone = timer.phone;
    stableUserId = ""; displayName = null;
    startListAuthorization = { mode: "registered_timer", phone: timer.phone, timerContactId: timer.id };
  }
  if (!phone) throw new Error("Remitente de WhatsApp invalido.");

  if (waId) {
    const duplicate = await prisma.message.findUnique({ where: { waId } });
    if (duplicate) {
      if (!duplicate.aiMetadata?.debounceProcessedAt && !startListAccess.isStartListMessage(duplicate)) {
        await scheduleConversationProcessing(duplicate.conversationId);
      }
      return { duplicated: true };
    }
  }

  const conversation = await findOrCreateConversation({
    phone,
    whatsappUserId: stableUserId,
    displayName,
  });
  const startListResult = await require("./startListWhatsapp").handleStartListInbound({
    conversation, waId, phone, whatsappUserId: stableUserId, text, timestamp, type, media,
    verified: startListVerified,
    authorization: startListAuthorization,
  });
  if (startListResult) return startListResult;
  const timerPhone = isWhatsappUserId(conversation.phone)
    ? null
    : normalizePhone(conversation.phone);
  const timer = timerPhone
    ? await prisma.timerContact.findFirst({
        where: { phone: timerPhone, active: true },
      })
    : null;
  const previousMessages = await prisma.message.findMany({
    omit: { mediaData: true },
    where: { conversationId: conversation.id },
    orderBy: { timestamp: "desc" },
    take: 12,
  });
  const previousHistory = previousMessages.filter(message => !startListAccess.isStartListMessage(message)).reverse().map(compactMessage);

  let mediaPayload = null;
  let mediaAnalysis = null;
  const contentType =
    type === "image" ? "IMAGE" : type === "document" ? "DOCUMENT" : "TEXT";
  const baseContent = String(text || "").trim();

  if (["IMAGE", "DOCUMENT"].includes(contentType) && media?.id) {
    mediaPayload = {
      mediaId: media.id,
      mediaMimeType: media.mimeType || null,
      mediaSha256: media.sha256 || null,
      mediaFilename: media.filename || null,
    };

    try {
      const downloaded = await downloadMedia(media.id);
      mediaPayload = {
        ...mediaPayload,
        mediaMimeType: media.mimeType || downloaded.mimeType,
        mediaSha256: media.sha256 || downloaded.sha256,
        mediaData: downloaded.buffer,
      };

      const analysisInput = {
        buffer: downloaded.buffer,
        mimeType: mediaPayload.mediaMimeType,
        filename: mediaPayload.mediaFilename,
        caption: baseContent,
        conversationContext: {
          previousUserType: conversation.userType,
          previousClassification: conversation.classification,
          history: previousHistory,
        },
      };
      mediaAnalysis = await require('./supportAgentsApi').withConversationEngine(conversation, () =>
        require('./codexMedia').usesCloud()
          ? { provider: 'codex_cloud', status: 'PENDING', summary: 'Adjunto recibido; analisis pendiente.', confidence: 0 }
          : contentType === "IMAGE" ? analyzeImageEvidence(analysisInput) : analyzeDocumentEvidence(analysisInput));
    } catch (error) {
      mediaAnalysis = {
        summary:
          contentType === "IMAGE"
            ? "No se pudo descargar o analizar la imagen recibida."
            : "No se pudo descargar o analizar el documento recibido.",
        error: error.message,
        relevance: "media",
        confidence: 0,
      };
    }
  }

  const content =
    contentType === "IMAGE"
      ? baseContent || "[Imagen recibida]"
      : contentType === "DOCUMENT"
        ? baseContent ||
          `[Documento recibido${mediaPayload?.mediaFilename ? `: ${mediaPayload.mediaFilename}` : ""}]`
        : baseContent;

  const inbound = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      waId,
      direction: "INBOUND",
      contentType,
      phone,
      whatsappUserId: stableUserId || null,
      content,
      ...(mediaPayload || {}),
      mediaAnalysis,
      rawPayload,
      timestamp,
    },
  });

  sendNewMessageNotification({
    conversation,
    message: inbound,
    userType: timer ? "TIMER" : conversation.userType,
  }).catch((error) => {
    console.warn("No se pudo enviar notificacion push:", error.message);
  });

  await scheduleConversationProcessing(conversation.id);

  return {
    duplicated: false,
    conversationId: conversation.id,
    inboundMessageId: inbound.id,
    scheduled: true,
    debounceMs: Math.max(0, Number(config.support.replyDebounceMs || 8000)),
  };
}

async function findOrCreateExotimerConversation({ competitionId, userId, userName, userRole, touchLastMessageAt = true }) {
  const normalizedCompetitionId = Number(competitionId);
  if (!Number.isInteger(normalizedCompetitionId)) throw new Error("competitionId invalido");
  if (!userId) throw new Error("userId requerido");

  const phone = buildExotimerConversationPhone({ competitionId: normalizedCompetitionId, userId });
  return findOrCreateConversation({
    channel: "EXOTIMER",
    phone,
    displayName: userName || `Usuario ExoTimer ${userId}`,
    userType: normalizeExotimerUserType(userRole),
    touchLastMessageAt,
  });
}

async function processInboundExotimerMessage({
  competitionId,
  userId,
  userName,
  userRole,
  text = "",
  context,
  operatorAuthorization,
  timestamp = new Date(),
}) {
  const content = String(text || "").trim();
  if (!content) throw new Error("Mensaje requerido");

  if (operatorAuthorization && !require('./timingOperatorContext').enabled()) {
    throw new Error('La operación asistida aún no está habilitada en el servidor. No se ejecutó ninguna acción.');
  }

  const normalizedCompetitionId = Number(competitionId);
  if (!Number.isInteger(normalizedCompetitionId)) throw new Error("competitionId invalido");
  if (require('./timingOperatorContext').enabled()) {
    require('./timingOperatorContext').openAuthorization(operatorAuthorization, {
      competitionId: normalizedCompetitionId, userId: String(userId), secret: config.security.exotimerApiKey,
    });
  }

  const conversation = await findOrCreateExotimerConversation({
    competitionId: normalizedCompetitionId,
    userId,
    userName,
    userRole,
  });

  const inbound = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      competitionId: normalizedCompetitionId,
      direction: "INBOUND",
      contentType: "TEXT",
      phone: conversation.phone,
      content,
      rawPayload: {
        source: "exotimer",
        ...(operatorAuthorization ? { operatorAuthorization } : {}),
        competitionId: normalizedCompetitionId,
        userId: String(userId),
        userName: userName || null,
        userRole: userRole || null,
        context: context || null,
      },
      aiMetadata: {
        source: "exotimer",
        page: context?.page || null,
        section: context?.section || null,
      },
      timestamp,
    },
  });

  await prisma.conversation.update({
    where: { id: conversation.id },
    data: { lastMessageAt: inbound.timestamp },
  });

  await scheduleConversationProcessing(conversation.id);

  return {
    duplicated: false,
    conversationId: conversation.id,
    inboundMessageId: inbound.id,
    scheduled: true,
    debounceMs: Math.max(0, Number(config.support.replyDebounceMs || 8000)),
  };
}

module.exports = {
  actionIdempotencyKey,
  buildExotimerConversationPhone,
  competitionPlanOverrides,
  enforceVerifiedActionReply,
  findOrCreateExotimerConversation,
  inspectAthleteResultPreflight,
  mergeActionInput,
  processInboundExotimerMessage,
  processInboundMessage,
  processInboundText,
  processConversationReply,
  resultHasPublishedTime,
  summarizeResultForClosure,
};
