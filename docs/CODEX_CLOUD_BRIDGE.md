# Puente de soporte a Codex Cloud

## Estado y alcance

Adaptador y vault implementados; despliegue en preparacion. El backend mantiene
el motor configurado anteriormente mientras no se cambie SUPPORT_REASONING_ENGINE.
La autorizacion del administrador incluye reemplazo y acciones reales, pero no se
debe activar hasta verificar autenticacion persistente y una prueba de extremo a extremo.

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
**No migra todavia percepcion de imagenes/PDF ni normalizacion de listados**: esas
funciones siguen usando OpenAI API. Por tanto no afirmar reemplazo integral o coste
API cero. Tampoco convierte cuotas ChatGPT en capacidad ilimitada o entrega garantizada.

## Configuracion del worker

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

El endpoint /health productivo respondio HTTP 200 con supportEngine=legacy:
no se realizo despliegue, cambio del motor ni mutacion de resultados.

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
