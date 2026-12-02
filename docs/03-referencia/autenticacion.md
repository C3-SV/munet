# Autenticación y autorización

## Activación y sesión

La búsqueda pública devuelve cuentas pendientes por código. La activación valida código, evento y contraseña inicial, guarda la identidad en Supabase Auth y activa la membresía. La sesión se solicita en un paso posterior, con el código de participante y la contraseña. Consulta [flujos funcionales](flujos-funcionales.md#activación-sesión-y-selección).

El cliente conserva el token y la selección en `localStorage`. Cerrar sesión limpia el estado local. No se observó revocación remota en ese recorrido. El cliente común de solicitudes autenticadas también limpia la sesión y redirige a login ante un 401.

`POST /auth/login` responde 401 `Credenciales invalidas` tanto si la contraseña no coincide como si el código no tiene membresía activa, para no revelar qué códigos existen (Q02-2, resuelto el 21 de noviembre de 2026). El motivo real solo queda en el registro de intentos (`MEMBERSHIP_NOT_FOUND` o `INVALID_CREDENTIALS`). La UI muestra «Credenciales inválidas» y ofrece «¿Primera vez? Activa tu cuenta», que abre la activación con el código escrito; la consulta de cuentas pendientes solo se hace al pulsar "Continuar". Otros 400, el 409 y los fallos de red conservan su mensaje.

## Límites de acceso

El acceso público comparte un límite por IP e instancia entre preactivación, activación e ingreso. `AUTH_IP_LIMIT_PER_MINUTE` acepta un entero positivo y su valor por defecto es 30 por minuto. Activación e ingreso conservan 10 solicitudes por minuto por IP y código. El ingreso bloquea un código tras cinco rechazos de credencial en 15 minutos. Los límites responden `429` y los fallos de infraestructura, `503`, sin sumar fallos de credencial ni invalidar la sesión local.

## Contexto de servidor

`requireAuth` valida el bearer token en Supabase Auth, resuelve el usuario interno, carga las membresías activas y adjunta el contexto a `req.auth`. Eventos usa su parámetro de ruta. Posts, comentarios, perfiles y DM usan `x-event-id`. El slug de muro identifica el muro dentro del evento. Los controladores y servicios comprueban permisos adicionales sobre el recurso.

La validación del token en Auth se guarda en caché hasta 15 s por instancia (`auth-token-cache.service.ts`; `AUTH_TOKEN_CACHE_TTL_MS`, `0` la apaga). Solo se cachea el usuario de Auth: la membresía y el rol se consultan en cada solicitud. Al suspender una cuenta se invalida su entrada; en otras instancias el corte efectivo lo da la membresía vacía (401). El listado de muros se cachea 15 s por instancia solo en lecturas del feed, reacciones, notificaciones y eventos; escrituras y autorizaciones leen en fresco.

Para resolver el contexto de cada solicitud, la API consulta Auth y luego usa `get_auth_context_by_supabase_auth_user_id` (migración 012) para leer usuario y membresías en un solo viaje a Postgres. El JWT y la autorización se validan en cada solicitud; el resultado no se memoiza. El endpoint GET /auth/context reutiliza el usuario verificado por el middleware para evitar una segunda llamada a Auth. Si la RPC aún no existe en el caché de esquema de PostgREST (`PGRST202`), se usa temporalmente la lectura anterior de usuario y membresías. Otros errores no activan ese fallback. La RPC solo se ejecuta con el rol `service_role`.

El canal privado de invalidación de reacciones valida al suscribirse el usuario activo, su membresía del evento y el acceso al muro. La autorización del socket puede quedar vigente tras un cambio de membresía mientras la conexión siga abierta; no se usa como autorización de datos. Cada `GET /posts/reactions` vuelve a validar el contexto y el acceso antes de leer.

## Administración

Las rutas administrativas con evento objetivo usan `requireEventAdmin`. La creación de eventos exige `ADMIN_TECH`. El listado exige `requireAdmin` y filtra los eventos administrados. Consulta [roles y permisos](../01-producto/roles-y-permisos.md) y [ADR-005](../06-decisiones/ADR-005-autorizacion-administrativa-por-evento.md).

El panel ofrece restablecimiento asistido y suspensión por evento. Solo un `ADMIN_TECH` activo del evento puede otorgar ese rol o restablecer la credencial inicial de una cuenta administrativa. Para cambiar una contraseña global de una identidad administrativa o con varias membresías, el operador debe ser `ADMIN_TECH` activo en todos los eventos de sus membresías sin borrado lógico. Los administradores conservan el restablecimiento de cuentas operativas de su evento dentro de ese alcance. El contexto se vuelve a leer al autenticar cada solicitud. La actualización de vistas abiertas y la revocación efectiva de suscripciones Realtime requieren verificación independiente.
