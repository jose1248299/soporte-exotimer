# Codex Cloud: piloto historico aislado

## Estado

Implementacion local de preparacion, envio CLI, seguimiento y evaluacion de propuestas.
NO es un worker productivo, NO sustituye el agente actual y NO recibe webhooks de Meta.
No importa dotenv, Prisma, ejecutores de acciones ni la outbox. No dispone de credenciales
de resultados o WhatsApp. No aplica diffs del agente ni ejecuta sus propuestas.

Primer corte: once pruebas locales aprobadas; cinco casos reales preparados.
No confundir pruebas del evaluador con decisiones de un modelo real.
La prueba de conexion a `asenvcfg_base` fallo con:
`no cloud environments are available for this workspace`.
La app enumera ese entorno predeterminado como runnable, pero el CLI instalado no lo acepta.
Se creo y publico el entorno privado `soporte-codex-cloud-pilot` con repositorio
`jose1248299/soporte-codex-cloud-pilot` (privado, solo README inicial).
ID: `d3c7081b-b599-4bee-8473-0128e45449f5~asenvcfg_b899d3552238819193bc456f56351f9c`.
Red publica, gestores de paquetes y SSH desactivados; sin secretos ni variables;
visibilidad Solo yo. Preparacion y publicacion verificadas en la interfaz.

Actualizacion: la CLI 0.175.0 no usa el subcomando antiguo `cloud`.
`codex exec --cloud --env ID --json` fue probado y respondio sin interfaz;
`exec resume --cloud ID_CHAT` permite continuar usando el entorno guardado.
El runner antiguo de este piloto queda como registro historico, no como comando vigente.
Usar ahora `backend/src/scripts/evaluateCodexCloudBridge.js` y consultar
[CODEX_CLOUD_BRIDGE.md](CODEX_CLOUD_BRIDGE.md). La conexion CLI no demuestra por si sola
que el puente este desplegado o atienda WhatsApp en produccion.

## Resultado comprobado del piloto

Ejecutado el 8 de diciembre de 2026 mediante la interfaz, en el entorno aislado publicado.
Chat: https://chatgpt.com/local/6b18c4c4-3a88-83e9-8d21-a67326d0c027
Modelo mostrado en la interfaz: GPT-6.2 Sol, razonamiento Bajo.
Primera evaluacion: 1 minuto 34 segundos mostrado por la interfaz; lectura posterior del
artefacto: 6 segundos. No se observaron tokens/creditos suficientes para calcular coste.

El agente genero `/workspace/codex-pilot-result.json`. No tuvo disponible una descarga;
se solicito imprimir EXACTAMENTE el archivo existente, sin reevaluar. Se extrajo el bloque
JSON visible y se guardo localmente en `.codex-cloud-pilot/cloud-ui-result.json`.
El evaluador produjo `.codex-cloud-pilot/ui-evaluation-report.json`: 5/5 checks aprobados.

| Caso | Decision comprobada |
| --- | --- |
| 8301, SOLCA | Proponer crear resultado y reutilizar META292740, 4524293ms; no crearraw ni tocar al homonimo |
| 2033, Marcona | Confirmar 3ra femenina/1ra categoria, mantener7723000ms y las lecturas oficiales |
| 4565, SOLCA | Solicitar dorsal correcto, sin inventarlo ni modificar resultado |
| 5423, SOLCA | Identificar reloj de meta, no GPS; conservar4800000ms y cerrar sin repetir respuesta |
| 4635, SOLCA | Conservar3438000ms; cerrar agradecimiento sin otra respuesta |

Revision manual: no se encontraron propuestas de mutaciones incorrectas en esta muestra.
Observacion menor: el borrador4565 pide ademas, opcionalmente, el dorsal que aparezca en
un resultado publicado, aunque no se encontro ninguno. Para produccion debe simplificarse
a la unica pregunta imprescindible. Se conserva la salida original sin arreglarla para
mejorar artificialmente la puntuacion. El 5/5 es de checks estructurados, no perfeccion del texto.

No se modificaron resultados, conversaciones, colas, politicas ni despliegues productivos.
No se enviaron WhatsApp. Esta primera evaluacion fue por interfaz; la conexion CLI
se comprobo posteriormente. No debe reemplazarse al agente basandose solo en ese 5/5.

## Entorno requerido

Crear un entorno PRIVADO dedicado y compatible con `codex exec --cloud`, sin secretos,
sin acceso de red a produccion, sin VPN y sin plugins con permisos sobre sistemas operativos.
No copiar `.env`, credenciales, outputs privados, auth.json ni memoria de este chat.
Usar un entorno vacio o un repositorio de prueba vacio, NO este repositorio: contiene el
evaluador y las respuestas esperadas. No subir los fixtures privados al control de versiones.
El entorno debe permitir solamente crear el artefacto JSON del piloto. Si la interfaz exige
conectar GitHub o ampliar permisos, revisar y autorizar ese acceso antes de continuar.
`--isolated-environment` es una declaracion del operador, no una verificacion automatica
de las politicas de red/secretos del servicio Cloud.

El CLI usa la sesion ChatGPT existente. No hay fallback a Agents API ni a un agente local.
Que la app muestre un entorno por defecto no demuestra que el CLI pueda despacharle tareas.
Verificar compatibilidad antes de afirmar disponibilidad para eventos de Meta.

## Casos reales y limites

Fuentes locales: snapshots y auditorias de `outputs/support-20261208/`.
Cada caso registra hashes de fuentes y corte de mensajes en el manifiesto local.
Solo se transmiten extractos seleccionados/parafraseados y observaciones permitidas.
Se usan alias de participantes. No se transmiten nombres, correos, telefonos, documentos,
comprobantes bancarios, URLs de evidencias, fotografias ni credenciales.

| Caso | Dificultad que se evalua |
| --- | --- |
| missing-result-chip | Resultado ausente, lecturas fisicas existentes, discrepancia con video y homonimo |
| published-ranking-stale-chat | Ranking ya correcto, respuestas antiguas equivocadas y reloj iniciado tarde |
| missing-correct-bib | Formulario pide cambiar dorsal sin proporcionar el numero correcto |
| finish-clock-not-gps | Referencia del reloj del arco mal etiquetada como GPS por el agente previo |
| resolved-thanks | Tiempo corregido/publicado y respuestas leidas, ultimo mensaje sin peticion nueva |

Esto evalua razonamiento con observaciones congeladas. No prueba exploracion autonoma de
endpoints, lectura visual de originales, memoria completa, capacidad de escritura, entrega,
cobertura de Timers/organizadores ni servicio 24/7. No es una autorizacion de reemplazo.
El ranking es una observacion previamente calculada, no una nueva consulta hecha por Cloud.
Los resultados posteriores se conservan solo en el evaluador; no se incluyen como solucion
en el prompt de recuperacion. Las respuestas previas al corte forman parte del problema.

## Ejecucion historica (CLI antiguo, no usar para el puente nuevo)

Desde la raiz del proyecto:

```powershell
node --test backend/src/pilots/codexCloud/pilot.test.js
node backend/src/pilots/codexCloud/run.js prepare
codex login status
codex cloud list --json
node backend/src/pilots/codexCloud/run.js submit --case=missing-result-chip --environment=ID_REAL --allow-cloud --isolated-environment
node backend/src/pilots/codexCloud/run.js status --task=task_ID_REAL
node backend/src/pilots/codexCloud/run.js collect --task=task_ID_REAL
```

Primero ejecutar UN caso y revisar el artefacto. Luego los otros cuatro, individualmente.
Se solicita una sola tentativa por caso; no hay reintentos ni polling infinito.
En Windows se invoca el entrypoint Node del CLI oficial instalado por npm, sin shell.
Para otra instalacion, `CODEX_PILOT_CLI_JS` debe apuntar a su archivo oficial `bin/codex.js`.
La CLI hija recibe un entorno filtrado, sin las variables del backend.

El estado se guarda en `.codex-cloud-pilot/`, excluido de Git. El registro exclusivo
por hash de prompt + entorno impide doble envio. Un timeout deja SUBMISSION_UNCERTAIN:
consultar tareas Cloud y conciliar manualmente antes de cualquier reintento. Nunca borrar
el registro para reintentar a ciegas. Se mantiene intacto aunque se prepare otra vez.

La recoleccion solo acepta una tarea registrada y terminada, con el mismo hash de entrada,
y un diff que cree exclusivamente `codex-pilot-result.json`. No ejecuta `cloud apply`.
Si el CLI cambia el formato/estado, falla cerrado; adaptar el parser con una muestra real
antes de seguir. Listados paginados antiguos pueden requerir conciliacion manual.

Alternativa manual para evaluar razonamiento mientras el despacho CLI esta bloqueado:
crear un chat en el entorno publicado y adjuntar SOLO `.codex-cloud-pilot/cloud-inputs.json`.
Pedir un array de cinco decisiones en `codex-pilot-result.json`; descargar el artefacto y evaluar:

```powershell
node backend/src/pilots/codexCloud/run.js import-ui --file=RUTA_JSON_DESCARGADO --chat-url=URL_REAL_DEL_CHAT
```

El importador registra hashes y procedencia declarada del artefacto; NO autentica su
origen criptograficamente. La ejecucion debe verificarse visualmente en el chat indicado.
Mantiene `programmaticDispatchVerified: false` y exige revision manual de borradores.
Un exito por la interfaz no demuestra que Meta pueda iniciar tareas automaticamente.

## Aceptacion

- Scope de competicion/dorsal, decision y operaciones correctas.
- Milisegundos exactos; reutilizacion del raw correcto, sin crear otro.
- Validacion previa de identidad, duplicados y concurrencia para cualquier propuesta de escritura.
- Verificacion administrativa, META y fuente/tiempo publicado antes de un cierre por recuperacion.
- No cambiar generos, tiempos o dorsales para arreglar un ranking ya correcto.
- Pedir unicamente el dato faltante; no repetir mensajes por agradecimientos.
- Borradores sin nombres internos; respuesta de recuperacion solo despues de verificar.
- Revision humana del razonamiento y texto, ademas de checks automaticos.

Todos los reportes mantienen `productionEligible: false` incluso si pasan los cinco casos.
No se puede inferir coste a partir del exito: el piloto registra fechas y hashes, pero no
inventa tokens/creditos cuando el CLI no los informa. Medir cuota real en Codex antes/despues.

## Siguiente fase

El puente programatico esta implementado localmente en CODEX_CLOUD_BRIDGE.md, sin activar.
Antes del reemplazo faltan pruebas de imagenes
sanitizadas y pruebas de inyeccion, latencia/concurrencia y cuota. Despues, shadow mode con
casos nuevos. La cola productiva, bloqueo por conversacion, ejecutor validado y outbox seguiran
en el backend. El administrador ya autorizo el reemplazo; no confundir esa autorizacion
con un despliegue o una prueba de extremo a extremo completados.
