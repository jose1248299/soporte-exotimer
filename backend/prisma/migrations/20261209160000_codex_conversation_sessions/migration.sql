CREATE TABLE "CodexConversationSession" (
  "conversationId" INTEGER NOT NULL PRIMARY KEY,
  "sessionId" TEXT,
  "environmentId" TEXT NOT NULL,
  "leaseOwner" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "blockedReason" TEXT,
  "lastMessageId" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CodexConversationSession_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CodexConversationSession_sessionId_key" ON "CodexConversationSession"("sessionId");
CREATE TABLE "CodexConversationTurn" (
  "conversationId" INTEGER NOT NULL,
  "messageId" INTEGER NOT NULL,
  "stage" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "output" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CodexConversationTurn_pkey" PRIMARY KEY ("conversationId", "messageId", "stage"),
  CONSTRAINT "CodexConversationTurn_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "CodexConversationSession"("conversationId") ON DELETE CASCADE ON UPDATE CASCADE
);
