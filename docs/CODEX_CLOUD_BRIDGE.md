# Puente de soporte a Codex Cloud

## Estado y alcance

Adaptador y vault desplegados el 8 de diciembre de 2026 (Peru), commit f71b960.
Activacion general verificada el 9 de diciembre de 2026 (Peru): el endpoint publico
confirma supportEngine=codex_cloud y rollout=all, y /health/db indica connected.
Se retiro exclusivamente SUPPORT_CODEX_CANARY_PHONE tras comprobar el canary.
Despliegue general: db184a0f-9352-43f6-8eb1-6ac4586147ac, estado Success Live.
Las acciones reales conservan sus permisos, validaciones y ejecutores existentes.

Flujo: webhook Meta -> ConversationReplyJob -> worker dedicado -> Codex Cloud ->
herramientas de lectura del backend -> decision validada -> ejecutores existentes ->
verificacion -> outbox -> acuses de Meta. No se cambia el webhook ni se entrega a
Cloud la base de datos, tokens Meta, credenciales Race Line o archivos del proyecto.

El adaptador usa @openai/codex **0.175.0**, fijado en package-lock.json:

- Inicio: `codex exec --cloud --env ID --json --ignore-user-config -`.
- Continuacion: `codex exec resume --cloud --json --ignore-user-config ID_CHAT -`.
- `resume --cloud` rechaza `--env`: usa el entorno del chat guardado.
- Cloud rechaza `--output-schema` en esta version. Se valida el sobre JSON localmente;
  hasta dos reparaciones de formato en el mismo chat, sin ejecutar lotes rechazados.
- El prompt viaja por stdin, nunca como argumento visible en el listado de procesos.
- El calculo de intervalos usa una herramienta aritmetica determinista, conservando
  horas y milisegundos; no se considera verificacion de publicacion.
- No se utiliza `codex cloud exec` del CLI antiguo ni una API privada de ChatGPT.

Incluye clasificacion/investigacion, composicion de respuestas y el razonamiento del
operador interno. Sus propuestas siguen pasando por la autorizacion del operador.
Imagenes y PDF de soporte usan ahora Codex Cloud. La normalizacion de listados
Excel/CSV sigue usando OpenAI API. Por tanto no afirmar reemplazo integral o coste
API cero. Tampoco convierte cuotas ChatGPT en capacidad ilimitada o entrega garantizada.

## Configuracion del worker

### Continuidad por conversacion

Activada el 9 de diciembre de 2026 a las 10:03:52 de Peru, codigo `54a6cd1`,
despliegue `4cd93efe-d784-488d-84d7-fcd4be56e388` (Success Live).
Comprobaciones: `/health` HTTP 200 con `conversationMode=persistent`, `/health/db`
HTTP 200 conectado y migracion aplicada. La version de release paso 242 pruebas
de servicios y 10 pruebas del piloto (una de fixtures locales omitida en el worktree).
Cinco casos historicos pasaron dentro del mismo chat Cloud, sin API operativa,
escrituras de resultados ni WhatsApp. Informe local: persistent-evaluation-1796828254261.json.
La entrega de dos mensajes nuevos de WhatsApp en el mismo chat requiere comprobar
los acuses reales; no se infiere del chequeo de salud ni de los recibos simulados.

La evolucion del 9 de diciembre agrega `SUPPORT_CODEX_PERSISTENT_THREADS=true`.
Requiere la migracion `20261209160000_codex_conversation_sessions`; con la variable
omitida o false conserva el comportamiento anterior. `/health` informa
`conversationMode=persistent` o `stateless` para comprobar la activacion real.

`CodexConversationSession` asocia el ID de Conversation con un solo chat Cloud,
su entorno, el ultimo mensaje incorporado y un lease. Clasificacion, consultas,
recibos verificados y redaccion continuan ese chat; mensajes posteriores lo reanudan
incluso tras un reinicio del backend. No se comparte un chat entre remitentes.
Exotimer conserva su agrupacion existente por usuario/competicion.

El backend sigue ejecutando acciones con sus permisos y comprobaciones vigentes.
Puede continuar hasta cuatro acciones verificadas del mismo lote y despues generar
una sola respuesta, indicando pendientes. No convierte consultas ni confirmaciones
pendientes en autorizacion. El operador interno conserva sus propias confirmaciones.
Los mensajes recientes viajan incrementalmente; `read_conversation_history` permite
leer paginas anteriores solo de la conversacion actual. El estado fresco prevalece
sobre recuerdos, especialmente si cambian participante, dorsal o competicion.

`CodexConversationTurn` conserva cada etapa por conversacion/mensaje/paso, su salida
y observaciones de investigacion. Una etapa completada se reutiliza sin otra llamada
Cloud. La auditoria de acciones evita repetir escrituras y la outbox evita reenviar
respuestas ya guardadas. SENT sigue sin equivaler a DELIVERED o READ.

El lease abarca investigacion, operaciones y commit de respuesta. Una operacion
incierta o una etapa interrumpida queda bloqueada para conciliacion, no se crea un
chat nuevo ni se reintenta una mutacion a ciegas. Para recuperar un bloqueo, primero
inspeccionar el chat guardado, las acciones, el estado publicado y la outbox;
restaurar solo etapas verificadas. No borrar marcadores RUNNING/BLOCKED sin esa
conciliacion. Desactivar la variable es un rollback de codigo, no una reconciliacion
de operaciones inciertas: no reprocesar esos trabajos automaticamente con otro motor.

Pruebas: `npm test` cubre continuidad, aislamiento, leases, caches y dos correcciones
con una sola respuesta. `evaluatePersistentCodex.js --allow-cloud --fixtures=RUTA`
usa cinco casos historicos anonimizados, lecturas congeladas y recibos simulados;
no modifica resultados ni envia WhatsApp. Requiere autenticacion dedicada y entorno
aislado. El informe se guarda fuera de Git en `.codex-cloud-pilot/`.
El mismo chat usa varios turnos internos; no elimina cuotas ni garantiza razonamiento
identico al de un operador humano.

### Imagenes y PDF

Con `SUPPORT_REASONING_ENGINE=codex_cloud`, el webhook descarga y conserva el adjunto
en Message con `mediaAnalysis.status=PENDING`. La cola lo analiza despues de adquirir
el lease de la conversacion, antes de investigar y responder. Ya no espera una llamada
a OpenAI API para guardar ese mensaje. Cada analisis queda como etapa `media:ID` en
el mismo chat persistente, con proveedor, hash, numero de paginas y sessionId.

Las imagenes PNG/JPEG/WebP se adjuntan mediante `codex exec [resume] --cloud --image`.
Los PDF se renderizan localmente, pagina por pagina, con PDF.js y canvas; todas las
paginas se adjuntan como imagenes junto al texto extraible. Esto incluye PDF escaneados
y no depende de OCR de otro proveedor. El renderizador corre en un proceso separado,
sin variables de credenciales, con heap limitado y un plazo de 45 segundos. Los
temporales privados se eliminan al terminar. No se publican URLs de los adjuntos.

Limites: 20 MB de entrada, 24 paginas y 32 MB de paginas renderizadas. PDF con clave,
ilegibles o fuera de limites quedan conservados como UNAVAILABLE con confianza cero;
se solicita una version compatible en vez de fingir una lectura parcial. Un fallo
de Codex queda en la cola/auditoria sin recurrir silenciosamente a OpenAI API.
El analisis no autoriza pagos ni mutaciones: siguen vigentes los permisos y
verificaciones de resultados. Las ramas legacy solo se usan si se selecciona ese motor.

Validacion real: `evaluateCodexMedia.js --allow-cloud --output=RUTA` envia una imagen
sintetica y un PDF escaneado de dos paginas, verifica hora de meta con milisegundos,
duracion GPS distinta, fecha, precios y un codigo visible solo en la segunda pagina.
Un tercer turno recupera datos de ambos adjuntos en el mismo chat, con API key vacia.
No llama APIs operativas ni envia WhatsApp. `/health` expone `mediaEngine=codex_cloud`.

Comando: `npm run start:codex-worker`.

| Variable | Valor / requisito |
| --- | --- |
| SUPPORT_REASONING_ENGINE | codex_cloud |
| SUPPORT_CODEX_ENV_ID | Entorno privado aislado del piloto, o su reemplazo validado |
| SUPPORT_CODEX_VAULT_KEY | Clave AES-256-GCM de 32 bytes en base64, secreto runtime separado de PostgreSQL |
| SUPPORT_CODEX_HOME | Solo alternativa con disco persistente, no necesario usando el vault |
| SUPPORT_CODEX_AUTH_PERSISTENT | Solo alternativa con disco persistente; no sustituye el vault |
| SUPPORT_CODEX_CANARY_PHONE | Solo administrador durante canary; vacio habilita todos los casos |
| SUPPORT_REPLY_CONCURRENCY | El worker la fija a 1 |
| DATABASE_URL y credenciales operativas | Las existentes del backend; no se heredan al CLI hijo |

El servicio existente puede ejecutar su consumidor habitual, con
SUPPORT_REPLY_WORKER_ENABLED=true y motor codex_cloud. El vault serializa el uso de
la sesion incluso durante un rolling deployment. No hace falta otro servidor.
La alternativa de componente separado requiere deshabilitar el consumidor HTTP.
No iniciar codexWorker para una prueba inocua: tras su probe consume casos reales.
Usar probeCodexCloud.js para comprobar conexion sin procesar conversaciones.

El entorno Cloud debe seguir sin secretos, red publica, SSH ni plugins externos.
El worker ejecuta el CLI desde una carpeta temporal vacia y filtra variables del hijo.
No habilitar shell, herramientas arbitrarias, escrituras directas en tablas de resultados
ni accesos de Cloud a la API de cronometraje. Conservar los permisos de las acciones.

### Formularios contradictorios y cierre parcial

Los formularios y aclaraciones de un remitente se interpretan en su mismo chat.
Intercambiar nombres en un formulario no prueba la existencia de otro reclamante.
El agente aclara quien corrio y el nombre solicitado, aprovecha respuestas previas
y contrasta evidencia/resultado antes de proponer un cambio permitido.

La comprobacion previa de resultados no resuelve solicitudes de atribucion,
datos personales u otros pendientes por el mero hecho de encontrar un tiempo.
El cierre final tampoco conserva un estado RESOLVED si hay solicitudes pendientes,
error, confirmacion pendiente o revision humana. Esto evita crear casos sucesivos
para el mismo seguimiento por un cierre anticipado.

`/health` expone `claimClosureFlow=pending_requests_guard`. La evaluacion
`evaluateClaimIdentityCloud.js --allow-cloud --output=RUTA` repite mensajes reales
del caso 11453 con Codex Cloud y consultas de solo lectura. Usa almacenamiento de
soporte y outbox simulados; cualquier cambio de identidad y su recibo de verificacion
son simulados. No acredita una correccion real ni envia WhatsApp al participante.

### Video Finish: investigar y cerrar

Con Codex Cloud, los formularios estructurados no omiten la investigacion. Sus
campos pasan como evidencia al mismo chat, que consulta identidad, resultado y
publicacion antes de decidir. La ruta determinista solo se conserva para el motor
anterior. Un resultado inexistente o una discrepancia requieren investigacion y
una pregunta concreta, no reutilizar una derivacion humana antigua.

El cierre de un reclamo de llegada requiere `remainingRequests=[]` y una lectura
nueva del mismo resultado: identidad, dorsal, distancia, fecha, META y tiempo
oficial entero deben coincidir con la publicacion del mismo `source_result_id` y
con la llegada solicitada. Los recibos de acciones anteriores no bastan. La
verificacion queda en `classification.resolutionAudit` del mensaje de respuesta.
No se repite una escritura cuando la llegada ya esta publicada.

`/health` identifica esta revision con
`videoFinishFlow=investigate_verify_close`. La prueba operativa
`backend/src/scripts/evaluateVideoFinishCloud.js --allow-cloud --output=...`
usa los casos 611/612/613 con lecturas reales y Codex Cloud, pero simula la
persistencia de soporte y la outbox, y rechaza escrituras en la API de resultados.
Requiere configuracion de lectura y la sesion dedicada de Codex; no incluir sus
credenciales ni el informe de datos reales en Git.

## Autenticacion durable

No copiar la sesion personal activa a varios equipos. Obtener una sesion dedicada con
`codex login` en un CODEX_HOME exclusivo; conservar su auth.json como secreto.
Codex mantiene y renueva los tokens. Serializar ejecuciones; no reponer el archivo
viejo en cada reinicio. No guardar auth.json en Git, logs, prompts ni repositorios Cloud.

El administrador autorizo crear y almacenar una sesion dedicada. Se autentico con
el flujo normal de Codex: no se habilito device auth ni se modifico la seguridad
de su cuenta. La sesion no se comparte con el Codex personal de escritorio.

CodexCloudCredential almacena solo AES-256-GCM autenticado. Su clave se conserva
fuera de la base como secreto runtime de DigitalOcean. Cada ejecucion reclama un
lease global de 120 segundos, renovado cada 20 segundos. Restaura auth.json en una
carpeta privada temporal, deja a Codex renovar y persiste el archivo renovado tras
cada turno, incluso si el turno falla. Luego elimina los temporales y libera el lease.
Ante perdida del lease aborta el CLI y no acepta su respuesta ni sobrescribe otra sesion.
Un apagado justo entre renovacion remota y checkpoint puede requerir nuevo login;
no se promete autenticacion indefinida. No reponer el bootstrap viejo en cada inicio.

La migracion 20261209040000_codex_cloud_credential fue aplicada y se hizo bootstrap
cifrado exclusivo. probeCodexCloud.js comprobo una llamada Cloud usando el vault,
sin llamadas operativas ni WhatsApp. El bootstrap no sobrescribe registros existentes.

Referencia: https://learn.chatgpt.com/docs/auth/ci-cd-auth.md

## Pruebas

Verificado el 8 de diciembre de 2026 (Peru): 235/235 pruebas del backend y
11/11 del piloto en el workspace. El checkout aislado de publicacion, sin cambios
ajenos pendientes, aprobo 232/232 pruebas. La ultima evaluacion real por CLI Cloud aprobo 5/5 casos
historicos con herramientas simuladas y continuacion del mismo chat. Latencias
por caso: aproximadamente 18-32 segundos. No son una garantia bajo carga.

Durante iteraciones previas se detectaron formato ambiguo, una interrupcion remota
y un error aritmetico de una hora. Se corrigieron el protocolo de continuacion y
la aritmetica mediante herramienta determinista. Tambien se aclaro la etiqueta
de cierre sin respuesta: en una iteracion el agente proponia el cierre correcto
sin mensaje pero con la etiqueta CONFIRM_PUBLISHED. No se relajo el evaluador.
Estos fallos no produjeron escrituras reales ni mensajes a participantes.

El release aislado paso 232/232 pruebas (las 3 pruebas adicionales del worktree
original pertenecen a cambios ajenos que no se publicaron). La conexion real y el
contrato de clasificacion/redaccion pasaron usando el vault sin mutaciones operativas.
El despliegue 225deaed-3b9d-45b1-b9bb-79842c2db065 arranco con codex_cloud y
/health respondio HTTP 200 con rollout=canary. La prueba del administrador entro
como mensaje 5458; la respuesta 5459 tiene clasificacion y redaccion codex_cloud,
action=null y acuse DELIVERED a las 23:06:14 del 8 de diciembre (Peru), sin READ.
Respondio solo con un saludo. Esta prueba verifica el circuito de mensajeria, no
una escritura real de resultados ni el rendimiento bajo carga. Tras comprobarla
se habilitaron todos los casos en el despliegue general del 9 de diciembre.
No se modificaron resultados ni se enviaron mensajes a participantes como prueba.
Al cierre se encontraron 10 trabajos FAILED previos a la activacion general,
sin leases activos: cuatro por falta de saldo API, dos por usage_limit_exceeded
y cuatro con errores genericos anteriores. No se relanzaron ni cerraron casos:
requieren conciliacion de hilos, acciones y entregas antes de cualquier reintento.
La primera actualizacion de spec reutilizo codigo anterior; fue necesaria una
compilacion explicita del ultimo commit para activar el adaptador.

`npm test` cubre contratos, permisos, cola, idempotencia, verificacion, outbox y puente.
`node backend/src/scripts/evaluateCodexCloudBridge.js --allow-cloud` usa los cinco casos
historicos anonimizados del piloto. Cada caso solicita una lectura al backend simulado
y continua el mismo chat Cloud con las observaciones congeladas. No importa Prisma,
no envia WhatsApp, no llama APIs operativas y no ejecuta propuestas de escritura.
El informe queda en `.codex-cloud-pilot/bridge-evaluation-report.json` (ignorado por Git).
Se requiere SUPPORT_CODEX_ENV_ID y SUPPORT_CODEX_HOME para la prueba real.

Pasar esta prueba no demuestra entrega WhatsApp, rendimiento bajo carga, lectura de
imagenes originales ni escrituras verificadas desde el servidor productivo.

## Activacion y reversion

1. La CLI DigitalOcean devolvio 401; el acceso del panel se recupero tras recargar.
2. Instalar SUPPORT_CODEX_VAULT_KEY como secreto runtime y SUPPORT_CODEX_ENV_ID;
   no poner SUPPORT_CODEX_AUTH_PERSISTENT=true sobre disco efimero.
3. Desplegar codigo revisado sin mezclar cambios ajenos del worktree, motor anterior activo.
4. Ejecutar probe y canary autorizado con el administrador, sin modificar resultados
   de participantes para probar. Comprobar hilo, auditoria y DELIVERED/READ reales.
5. Retirar SUPPORT_CODEX_CANARY_PHONE tras comprobar el canary y observar cola,
   latencia, cuota y acuses. Solo casos reales claros pueden producir mutaciones.
6. Para revertir, drenar trabajos activos y seleccionar el motor anterior.
   No borrar acciones, outbox, leases o sesiones para forzar reintentos inciertos.

Errores de Cloud dejan trabajos pendientes con el backoff habitual, sin fallback
oculto al agente API. Los chats Cloud conservan evidencia compartida: revisar la
retencion y acceso de la cuenta antes de enviar casos reales. Este adaptador no
declara eliminacion remota ni cancelacion confirmada al vencer un timeout local.
