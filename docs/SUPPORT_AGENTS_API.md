# Agents API: motor de soporte

## Estado

Version estabilizada para despliegue autorizado el 30 de noviembre de 2026.
El valor por defecto sigue siendo legacy para permitir una activacion explicita.
Una prueba historica aprobada no autoriza por si sola un despliegue.

### Produccion verificada

- Activado el 30 de noviembre de 2026 a las 20:02 (America/Lima).
- Codigo `ba4de44`, deployment `38371921-ab9d-459b-9bd1-554ac201f6de` en DigitalOcean.
- `SUPPORT_REASONING_ENGINE=agents_api`; `/health` confirma el motor nuevo,
  `/health/db` devuelve connected y `/api/conversations` sin token devuelve 401.
- Prueba real del flujo desplegado: entrada de administrador 4770, respuesta 4771.
  Clasificacion y redaccion registran provider agents_api. Intent message_delivery_test,
  sin accion de dominio ni intervencion humana. Outbox DELIVERED, un solo intento.
  Investigacion 15526 ms y redaccion 5491 ms. El trabajo termino y se libero la cola.
- No se reprocesaron reclamos historicos ni se reactivaron automatizaciones.
  Cuatro trabajos FAILED anteriores siguen pendientes; este despliegue no los reenvia.

### Verificacion del 30 de noviembre de 2026

- 213 tests automatizados aprobados en una copia exacta del indice de release,
  excluyendo cambios locales independientes. Incluyen transporte, permisos, recuperacion,
  milisegundos, conflictos, propuestas del operador y regresiones de la outbox.
- Prueba real autorizada de generacion y entrega al administrador: entrada 4767,
  salida 4769, un intento, acuse DELIVERED. Usa el runtime real y la outbox habitual;
  no ejecuta todo el clasificador/processor ni modifica casos o resultados.
- Las cinco pruebas de roles/contexto aprobaron juntas en
  `agents-api-roles-1796085508526.json`: Timer (preview y mensaje de prueba),
  operador interno (consulta real reconstruida), comprador y organizador.
  No equivalen a ejecutar escrituras reales de todos esos roles.
- Los tests de flujo ejecutan el processor, politicas, handlers y outbox reales
  con dependencias simuladas: persistencia, cierre parcial, error de composicion,
  entrega incierta, bloqueo ocupado y publicacion eventual sin repetir cambios.
- El bloqueo de recuperacion se comprobo ademas en PostgreSQL real, con un ID de
  bloqueo reservado a la prueba, sin acceder ni modificar competiciones.
- La tanda completa `agents-api-evaluation-1796081233789.json` aprobo 4 de 6 casos.
  Fallaron la identidad canonica del caso 2294 y el plazo de respuesta del caso
  de tiempo ambiguo. No ocultar estos fallos al calcular la aceptacion.
- Tras ajustar identidad/catalogo, 2294 aprobo individualmente en
  `agents-api-evaluation-1796081258021.json`: 3731488 ms, sin inventar raws.
- El caso de tiempo ambiguo aprobo individualmente en
  `agents-api-evaluation-1796081361792.json`: solicita aclarar "45", sin escribir.
- El caso 1186 aprobo ejecucion simulada con 2917093 ms. Los otros aprobados
  distinguen pago/confirmacion, edicion de bases y agradecimiento sin nuevo reclamo.
- Se corrigio la limpieza de sesiones: un turno activo debe cancelarse antes de
  eliminar la sesion; DELETE puede devolver 409 mientras esta en curso.
- Tanda `agents-api-evaluation-1796083108183.json`: hubo fallos de conexion al
  crear una sesion y al consultar PostgreSQL. Una sesion cuya limpieza fallo se
  elimino posteriormente de forma comprobada. No se repitieron escrituras.
- La revision manual detecto un falso positivo adicional: el caso de bases de
  otra edicion conservaba un ID antiguo aunque pedía correctamente las bases de
  2026. Ahora la evaluacion exige el ID correcto (o ninguna asignacion), y una
  consulta fallida no autoriza adoptar ese ID. La prueba aislada posterior
  `agents-api-evaluation-1796084046390.json` identifico correctamente 606.
- La tanda final `agents-api-evaluation-1796084177271.json` volvio a agotar
  180 segundos en pago/confirmacion (`agent_deadline_exceeded`), tras tres
  consultas exitosas. Termino con 4/6: el otro fallo fue P1001 al leer PostgreSQL
  para el caso de tiempo ambiguo. Las pruebas aisladas de ese caso y del
  agradecimiento aprobaron antes. No confundir estos fallos de ejecucion con
  decisiones incorrectas, ni declarar una tanda completamente aprobada.
  Estos resultados motivaron la estabilizacion descrita a continuacion.

- Tras estabilizar los plazos y lecturas, las tandas completas
  `agents-api-evaluation-1796085498385.json` y
  `agents-api-evaluation-1796085964313.json` aprobaron 6/6 cada una. La segunda
  ejecuto los archivos exactos del indice de release, sin cambios locales ajenos.
- Prisma reintenta solamente lecturas ante P1001/P1002/P1017/P2024, hasta tres
  intentos. No reintenta escrituras, SQL libre ni transacciones abortadas.
- Investigacion: 300 segundos. Redaccion: 90 segundos con razonamiento bajo.
  La auditoria conserva duraciones y consumo de ambas etapas.
- Se verificaron lecturas e interaccion transaccional con PostgreSQL real.

No se ha hecho una prueba de carga ni escrituras reales de todos los roles.
Las verificaciones de publicacion de las escrituras simuladas usan
respuestas del resultado historico recuperado, no una nueva escritura publicada.
No se han enviado mensajes a atletas ni cambiado sus resultados en estas pruebas.
Los unicos envios de prueba reales fueron al administrador autorizado, incluidos
el canary previo y la comprobacion completa posterior al despliegue descrita arriba.

## Arquitectura

- `supportAgentsApi.js` usa sesiones gestionadas de Agents API, sin shell,
  navegador, filesystem remoto ni acceso directo a credenciales de Race Line.
- La investigacion usa funciones GET enumeradas en `supportAgentReads.js`.
  Busca primero por dorsal y, cuando es necesario, por identidad e inscripcion.
- La decision se valida con el contrato existente; las acciones siguen pasando
  por las politicas, handlers, auditoria, bloqueo de conversacion y outbox actuales.
- `timingOperator.js` puede usar el mismo runtime, conservando autenticacion del
  operador, propuestas durables y confirmaciones de riesgo. El modelo no puede
  confirmar por si mismo una propuesta.
- Las sesiones se eliminan al finalizar o fallar. Su ID, herramientas consultadas
  y observaciones quedan en `agentAudit` de la clasificacion. La fuente de verdad
  de la conversacion sigue siendo PostgreSQL.
- No se vuelve silenciosamente al modelo anterior ante un error del nuevo motor.
  La cola conserva un error sanitizado y aplica su politica de reintentos vigente.
- GET y entrega de resultados de herramientas tienen reintentos acotados; los
  eventos conservan la clave de idempotencia. Una creacion de sesion con respuesta
  desconocida no se repite dentro de la misma llamada.
- Las dos recuperaciones se serializan por competicion mediante advisory lock
  transaccional de PostgreSQL. Esto no bloquea ediciones externas del administrador.
- La proyeccion publica se relee hasta cuatro veces, sin repetir la mutacion. Si
  sigue pendiente, se guarda un checkpoint y se reintenta en cola sin anunciar
  exito ni cerrar el caso. Una lectura posterior reutiliza el resultado existente.
- Las consultas grandes del operador respetan el limite UTF-8 del runtime y
  solicitan lecturas por configuracion, sin truncar campos silenciosamente.

El cambio sustituye investigacion/decision y redaccion, no los analizadores
especializados de imagenes, PDF y listados. Los flujos deterministas de Video Finish
y confirmacion explicita de un plan de Timer se conservan.

## Configuracion

```dotenv
SUPPORT_REASONING_ENGINE=legacy
SUPPORT_AGENTS_MODEL=gpt-6-astra
SUPPORT_AGENTS_TIMEOUT_MS=300000
SUPPORT_AGENTS_REPLY_TIMEOUT_MS=90000
SUPPORT_REPLY_CONCURRENCY=
```

`agents_api` activa el candidato; cualquier otro valor conserva el motor anterior.
Utiliza `OPENAI_API_KEY` existente. No configurar este valor en produccion hasta
superar los criterios de aceptacion. No necesita migracion de tablas.
Concurrencia vacia: 3 conversaciones por lote con agents_api, 1 con legacy.
Se puede configurar entre 1 y 4; los leases siguen siendo exclusivos por hilo.

Las nuevas recuperaciones `EXOTIMER_RECOVER_RESULT_BIB_CHIP` y
`EXOTIMER_RECOVER_MISSING_RESULT` tambien rechazan ejecucion con el motor apagado.
Requieren identidad canonica coincidente, inscripcion del mismo evento,
foto del dorsal analizada (confianza minima 0.8), ausencia de conflictos y
lecturas reales SALIDA/META. No aprueban pagos ni crean lecturas artificiales.
Conservan milisegundos y verifican el mismo `source_result_id` publicado.

## Evaluacion reproducible

```powershell
npm test
node backend/src/scripts/evaluateSupportAgents.js --live
node backend/src/scripts/evaluateSupportAgents.js --live --case=missing-bib-1186
node backend/src/scripts/evaluateSupportAgentRoles.js --live
```

`--live` consume API de OpenAI. Lee hilos y datos administrativos reales, pero las
herramientas del modelo acceden a fixtures en memoria. Las mutaciones se simulan
con el handler real y respuestas de la correccion historica; nunca se ejecuta un
POST/PATCH real de dominio ni se envia un WhatsApp en esta evaluacion.
`testAgentsWhatsappDelivery.js --send --inbound=<id>` es una prueba DIFERENTE:
envia realmente solo a la conversacion del administrador autorizada, exige una
entrada reciente de prueba y conserva una marca por entrada para no duplicar.
No ejecutarlo sin autorizacion expresa ni usarlo para reenviar mensajes historicos.

Los cortes del historial excluyen las respuestas y auditorias de la solucion manual.
Para las recuperaciones se reconstruye el estado anterior documentado. Los demas
casos combinan el hilo historico con una lectura actual, por lo que NO representan
una instantanea completa de todos los datos de aquel momento. Los datos de imagen
son analisis previamente almacenados, no una nueva prueba de vision del adjunto.

Los informes locales estan en `outputs/agents-api-evaluation-*.json`. No subirlos
al repositorio: contienen contexto de soporte. La redaccion de contactos no
convierte estos archivos en datos anonimos.

Casos incluidos: resultado inexistente (2294), dorsal/chip sin asignar (1186),
inscripcion pagada frente a confirmada, bases de otra edicion, tiempo ambiguo y
agradecimiento despues de una solucion. Se comprueban decision, investigacion,
ejecucion simulada cuando corresponde y respuesta redactada.

## Condiciones para reemplazar produccion

1. Suite automatizada sin regresiones y ejecuciones historicas repetidas estables.
2. Resultado ausente y dorsal/chip sin asignar resueltos sin inventar identidad,
   tiempo, categoria ni lecturas. Solicitar datos cuando realmente falten.
3. Aceptacion del flujo completo de soporte: clasificacion, politicas, accion,
   cierre de pendientes parciales, persistencia de respuesta y outbox. La prueba
   historica NO ejecuta todo `processConversationReply` ni cierra casos; los tests
   de flujo adicionales cubren ese recorrido con almacenamiento y red simulados.
4. Pruebas de Timer, usuario interno, organizador y comprador, incluidos permisos,
   edicion/creacion, adjuntos y recuperacion tras fallos. Los tests unitarios de
   operador no sustituyen esta aceptacion contra Agents API real.
5. Validar concurrencia entre conversaciones del mismo atleta, timeout despues de
   una escritura, publicacion eventual y recuperacion sin duplicados. La relectura
   inmediata antes de escribir NO equivale a compare-and-swap atomico del backend.
6. Prueba controlada de entrega WhatsApp. Aceptacion de Meta o SENT no prueba
   DELIVERED/READ. No reenviar historicos para hacer esta prueba.
7. Revisar coste y latencia bajo carga: hay sesiones separadas de investigacion y
   redaccion; limite de 12 llamadas, 300 s de investigacion y 90 s de redaccion, ademas de
   las esperas de solicitudes en curso. El candidato permite concurrencia acotada,
   pero eso no sustituye una prueba de carga. Los nuevos limites aprobaron dos
   tandas completas; no garantizan ausencia de fallos futuros del proveedor.

`productionEligible` permanece false en los informes porque esta suite por si sola
no acredita esos puntos. No existe despliegue automatico disparado por un informe.
Si se habilita posteriormente, revertir solo el motor a `legacy` conserva mensajes,
auditoria y outbox; antes hay que dejar terminar las operaciones ya iniciadas.

## Referencias

- https://developers.openai.com/api/docs/guides/agents-api/overview
- https://developers.openai.com/api/docs/guides/agents-api/tools/functions
- https://developers.openai.com/api/docs/guides/agents-api/sessions/events
