# TaskFlow — Despliegue

Guía para poner TaskFlow en producción. Las decisiones de stack que hay detrás están en [`decisiones.md`](./decisiones.md).
Aquí solo está el "cómo", y lo que rompe si se hace de otra forma.

## Topología

| Pieza         | Dónde               | Dominio                        |
| ------------- | ------------------- | ------------------------------ |
| Frontend      | Vercel              | `taskflow.oscaresteve.dev`     |
| Backend       | Railway (o similar) | `taskflow-api.oscaresteve.dev` |
| Base de datos | Neon                | —                              |
| Archivos      | Neon Object Storage | `<endpoint>/<bucket>`          |

## El backend necesita un subdominio propio, no la URL de la plataforma

Esto no es estético: es la condición para que funcione el login.

`src/shared/security/cookies.ts` emite `accessToken` y `refreshToken` con `sameSite: "lax"`
hardcodeado y **sin** atributo `domain`. Con `sameSite: "lax"` el navegador no manda la cookie en
peticiones _cross-site_ que no sean una navegación de primer nivel — y el `fetch` de
`src/lib/http/client.ts` del frontend, con `credentials: "include"`, es exactamente eso.

Lo que decide si dos orígenes son _same-site_ es el dominio registrable, no el host:

- `taskflow.oscaresteve.dev` → `taskflow-api.oscaresteve.dev`: **same-site** (los dos cuelgan de
  `oscaresteve.dev`). La cookie viaja. No hay que tocar una línea de `cookies.ts`.
- `taskflow.vercel.app` → `taskflow-api.up.railway.app`: **cross-site** (dominios registrables
  distintos, y además ambos están en la Public Suffix List). El navegador descarta la cookie y
  **el login no funciona**, sin ningún error claro en la consola.

Así que hay que darle a Railway un dominio propio (`CNAME` desde `oscaresteve.dev`) y apuntar
`NEXT_PUBLIC_API_URL` a ese subdominio. Si en algún momento hiciera falta desplegar en dominios
distintos de verdad, el cambio obligatorio es `sameSite: "none"` + `secure: true` en las dos cookies;
`"none"` sin `secure` lo rechazan todos los navegadores.

## Variables de entorno

Las 21 que valida `src/config/env.ts`. La plantilla con los valores de local está en `.env.example`;
esta tabla es solo lo que cambia en producción.

| Variable                 | Producción                                                       |
| ------------------------ | ---------------------------------------------------------------- |
| `DATABASE_URL`           | cadena **directa** de Neon, con `sslmode=verify-full`            |
| `PORT`                   | lo inyecta la plataforma; no fijarlo a mano                      |
| `NODE_ENV`               | `production` — **de esto depende `secure` en las cookies**       |
| `BCRYPT_SALT_ROUNDS`     | `12`                                                             |
| `JWT_ACCESS_SECRET`      | secreto real, mínimo 32 caracteres                               |
| `JWT_REFRESH_SECRET`     | otro secreto real, distinto del anterior                         |
| `JWT_ACCESS_EXPIRES_IN`  | `15m`                                                            |
| `JWT_REFRESH_EXPIRES_IN` | `30d`                                                            |
| `CORS_ORIGIN`            | `https://taskflow.oscaresteve.dev`                               |
| `COOKIE_DOMAIN`          | `.oscaresteve.dev` — **con el punto**; ver la nota               |
| `RATE_LIMIT_WINDOW_MS`   | `900000` (15 min)                                                |
| `RATE_LIMIT_MAX`         | `600` — ver la nota                                              |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `900000`                                                      |
| `AUTH_RATE_LIMIT_MAX`    | `20`                                                             |
| `S3_ENDPOINT`            | el `AWS_ENDPOINT_URL_S3` que da Neon                             |
| `S3_REGION`              | la región del bucket, p. ej. `eu-central-1`                      |
| `S3_ACCESS_KEY_ID`       | credencial de Neon (la misma que respalda la base de datos)      |
| `S3_SECRET_ACCESS_KEY`   | credencial de Neon                                               |
| `S3_BUCKET_NAME`         | nombre del bucket de Neon, ver la nota                           |
| `S3_FORCE_PATH_STYLE`    | **`true`** — Neon exige path-style, igual que MinIO              |
| `S3_PUBLIC_URL_BASE`     | `${S3_ENDPOINT}/${S3_BUCKET_NAME}`                               |

Seis merecen atención porque son las que se olvidan:

- **`NODE_ENV=production`.** `cookies.ts` deriva `secure` de aquí (`env.NODE_ENV !== "development"`).
  Si se queda en `development`, las cookies salen sin `Secure` sobre HTTPS.
- **`COOKIE_DOMAIN=.oscaresteve.dev`.** Sin ella las cookies salen *host-only* y el navegador solo
  las manda a `taskflow-api.oscaresteve.dev`. Las peticiones del navegador a la API funcionarían
  igual, así que el síntoma engaña: **el login devuelve 200 y aun así la aplicación te deja en la
  pantalla de entrada**, porque el servidor de Next corre en el otro subdominio y nunca ve la cookie
  para renovar el token. En local se deja vacía, que `localhost` no tiene dominio padre.
- **`sslmode=verify-full`, y la cadena directa, no la del pooler.** Directa porque `migrate deploy`
  usa advisory locks, que el pooler en modo transacción no sostiene. Y `verify-full` porque hoy `pg`
  trata `require` como alias suyo, pero en `pg` v9 pasará a la semántica de libpq, que cifra **sin
  verificar el certificado**: dejarlo en `require` significa que una actualización de dependencias
  degrada la conexión en silencio. Ponerlo explícito fija el comportamiento y quita el aviso de
  arranque.
- **Los cuatro límites de rate limiting, aunque tengan valor por defecto.** Los defaults del esquema
  son 100 peticiones por IP cada 15 minutos, pensados para una API que se llama a mano, no para un
  frontend SPA: una sola pantalla del tablero dispara decenas de peticiones, así que un visitante
  normal empezaría a ver `429` a los pocos minutos. `600` deja holgura de sobra para alguien que
  navega y sigue acotando el abuso. El de `auth` va aparte y más bajo (`20`) porque protege de la
  fuerza bruta, y nadie inicia sesión veinte veces en un cuarto de hora.
- **`S3_FORCE_PATH_STYLE=true`.** Neon usa path-style (`host/bucket/key`), igual que MinIO en local,
  así que esta variable vale lo mismo en los dos entornos. Ojo: el valor por defecto del esquema es
  `false`, así que hay que ponerla explícitamente.
- **El bucket tiene que declararse `public_read`.** `buildPublicUrl()` en
  `src/shared/storage/storage.service.ts` compone `${S3_PUBLIC_URL_BASE}/${key}`, y el navegador pide
  esa URL sin credenciales. Un bucket `private` exige firmar cada lectura, y los avatares saldrían
  rotos. Da `403 AccessDenied` sobre una URL que, con firma, devuelve el objeto perfectamente: si las
  subidas van bien pero las imágenes no se ven, es esto y no la URL.

La ruta de subida está **verificada contra Neon real**, no solo deducida de la documentación: la URL
prefirmada de `PutObject` viaja con `content-length` en `X-Amz-SignedHeaders` y Neon la respeta, así
que `getUploadUrl` no necesita ningún ajuste. Y la propiedad que busca ese diseño se mantiene: un
`PUT` de un tamaño distinto al firmado se rechaza con un 403, de modo que esos bytes nunca llegan al
bucket.

**El bucket se llama `taskflow-uploads` en los tres entornos** (`taskflow-uploads-test` para la suite).
Se llamó `taskflow-avatars` al principio, porque los avatares de workspace fueron el primer caso de uso,
pero el nombre ya mentía: las `key` son `users/<id>/...` y `workspaces/<id>/...`, es decir, el bucket está
particionado por la entidad dueña y no por el tipo de contenido, y los adjuntos de tareas entrarán ahí
mismo como `tasks/<id>/...` — que es justamente la razón de haber diseñado la subida con URL prefirmada
en vez de un proxy por el backend (está en [`decisiones.md`](./decisiones.md)).

Los entornos no tendrían por qué coincidir, porque el nombre viaja en `S3_BUCKET_NAME` y las `key` son
relativas al bucket, pero compartirlo es deliberado: `S3_BUCKET_NAME` y `S3_PUBLIC_URL_BASE` tienen así
la misma forma en local y en producción, por el mismo motivo que `S3_FORCE_PATH_STYLE`. Y conviene
acertar a la primera: renombrar un bucket con objetos dentro obliga a moverlos y a reescribir las `key`
guardadas en base de datos.

En el frontend (Vercel) solo hay una variable: `NEXT_PUBLIC_API_URL=https://taskflow-api.oscaresteve.dev/api`.
El sufijo `/api` va incluido; `src/lib/config/env.ts` deriva de ahí el origen pelado para el socket.

## Lo que hacía falta en el código (resuelto)

Cuatro de los cinco puntos que bloqueaban el primer despliegue ya están en el código; el quinto se
cerró decidiendo que no hacía falta. Quedan aquí porque la razón de cada decisión sigue importando.

### 1. La seed ya no puede borrar producción por accidente

`assertSafeToReset()` (`src/prisma/seed.ts`) corre antes de `resetDatabase()` y mira el **host de
`DATABASE_URL`**, no `NODE_ENV`: el accidente realista es lanzar la seed desde local —donde
`NODE_ENV` vale `development`— con la URL de producción delante. Pasa sin más si el host es
`localhost`, `127.0.0.1` o `::1`; en cualquier otro caso aborta nombrando el host y exige
`SEED_ALLOW_REMOTE=1`.

Esa es también la vía para sembrar Neon la primera vez:

```bash
SEED_ALLOW_REMOTE=1 DATABASE_URL="<cadena de Neon>" pnpm db:seed
```

### 2. Arranque en producción: `build` + `start`

- `pnpm build` = `prisma generate && tsc -p tsconfig.build.json` → compila a `dist/`.
- `pnpm start` = `node dist/server.js`.

`tsconfig.build.json` extiende el de la raíz con `noEmit: false`, `outDir` y `rootDir`. El de la
raíz se queda en `noEmit: true` porque allí solo comprueba tipos. Esto importa:
`rewriteRelativeImportExtensions` solo reescribe el `.ts` literal de los imports relativos a `.js`
**cuando tsc emite de verdad**, así que la emisión es justamente lo que hace válidas las
extensiones del código fuente. Verificado: compila, el `dist` arranca y sirve peticiones, y el
cliente de Prisma generado es TypeScript puro (sin binarios que haya que copiar aparte).

`tsx` se queda en `devDependencies`: producción corre JavaScript ya compilado.

En Railway: build `pnpm build`, start `pnpm start`. `dist/` está en `.gitignore`.

### 3. Health en `GET /api/health`

`src/routes/health.routes.ts` devuelve `200` con `{ status, uptime }`. **No toca la base de datos**:
la plataforma decide con esta respuesta si el despliegue está vivo, y si consultara Postgres un hipo
de Neon lo tumbaría sin que al proceso le pase nada.

Se monta en `src/app.ts` **antes de `apiLimiter`** y fuera del router de dominio: la plataforma lo
consulta cada pocos segundos, y gastando cuota de rate limit acabaría recibiendo un `429` y dando el
despliegue por muerto.

### 4. `CORS_ORIGIN` sigue admitiendo un solo origen, a propósito

`z.string().min(1)` sin `split`, y se usa tal cual en el `cors()` de `src/app.ts` y en el CORS del
servidor de socket.io. Solo hay dos entornos —local y la demo del portfolio—, así que un origen por
entorno es exactamente lo que hace falta, y partir la variable por comas sería configurabilidad que
nadie usa.

La consecuencia a tener presente: **los preview deployments de Vercel no pueden hablar con la API**,
porque cada uno tiene su propia URL y el único origen permitido es el de producción. Si alguna vez
hacen falta previews funcionales, el cambio es parsear la variable como lista y pasar el array a las
dos configuraciones (las dos lo aceptan sin más).

### 5. El bind del servidor es explícito

`httpServer.listen(env.PORT, "0.0.0.0")` en `src/server.ts`. Node ya hacía bind a todas las
interfaces por defecto, pero dejarlo implícito es la causa número uno de "el despliegue no
responde".

## Pasos del primer despliegue

1. **Neon.** Crear el proyecto y copiar la cadena de conexión con `sslmode=require`.
2. **Migraciones.** `DATABASE_URL="<Neon>" pnpm exec prisma migrate deploy`.
3. **Object Storage.** Declarar el bucket en `neon.ts` como `public_read` (ver la nota del nombre
   más abajo) y aplicarlo con `neon deploy`. Las credenciales se sacan con `neon env pull`, que las
   escribe como `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3` y `AWS_REGION`:
   hay que copiarlas a los nombres `S3_*` que usa el proyecto.
4. **Railway.** Conectar el repo, build `pnpm build`, start `pnpm start`, health check
   `/api/health`, y las variables de la tabla de arriba. **Una sola instancia, autoescalado
   desactivado** (ver más abajo).
5. **Dominio.** `CNAME` desde `oscaresteve.dev` a Railway para `taskflow-api.oscaresteve.dev`, y
   `CORS_ORIGIN` apuntando al dominio del frontend. Sin esto el login no funciona (primera sección).
6. **Semilla.** `SEED_ALLOW_REMOTE=1 DATABASE_URL="<Neon>" pnpm db:seed`.
7. **Vercel.** `NEXT_PUBLIC_API_URL=https://taskflow-api.oscaresteve.dev/api`.

## `trust proxy` y el rate limiting

Railway (y cualquier proxy inverso delante del backend) hace que todas las peticiones lleguen desde
la IP interna del proxy, no la del cliente real, salvo que Express confíe explícitamente en la
cabecera `X-Forwarded-For`. `src/app.ts` ya fija `app.set("trust proxy", 1)`, así que el rate
limiting por IP (`express-rate-limit`, en `src/shared/middlewares/rate-limit.ts`) ve la IP real del
cliente en vez de compartir el contador entre todo el mundo. `1` (y no `true`) le dice a Express que
confíe en un único salto de proxy, que es la topología real; `true` confiaría en toda la cadena de
cabeceras, que un cliente podría falsificar. Si el backend acabara detrás de más de un proxy (por
ejemplo, un CDN delante de Railway), ese `1` tendría que subir para contar los saltos nuevos.

## Una sola instancia, sin autoescalado

El publicador de socket.io es **en proceso**: `src/socket/realtime.ts` guarda un `io` en memoria. Con
dos réplicas de Node, un cliente conectado a la instancia A no recibe los eventos que emite la B, así
que la mitad de los usuarios vería un tablero que no se actualiza. Para escalar hace falta el adaptador
de Redis.

Mientras no esté, hay que fijar el servicio a **una instancia** y desactivar el autoescalado.

Además, la ruta del socket es `/socket.io`, **fuera de `/api`**. En Railway no hay problema porque es
el mismo proceso Node sirviendo todo, pero cualquier proxy inverso que se ponga delante tiene que
enrutarla aparte, y permitir el upgrade a WebSocket.

## Sobre dormirse y los cold starts

Neon se eligió, entre otras cosas, porque despertar le cuesta nada: el proyecto tiene que estar
disponible en el portfolio en cualquier momento. Matiz importante, porque es fácil contarlo mal: en el
plan Free la compute de Neon **sí** escala a cero a los 5 minutos de inactividad, y no es configurable
hasta el plan Launch. Lo que la salva es la magnitud — el arranque en frío son unos cientos de
milisegundos, imperceptible al abrir la demo. El mismo criterio aplica al backend, y ahí es donde los
free tier se complican, porque hablan de otra escala:

- **Render (free):** duerme a los 15 minutos de inactividad y tarda ~50 s en despertar. Un recruiter
  que abre el enlace y ve una pantalla en blanco medio minuto no vuelve. Son dos órdenes de magnitud
  por encima del cold start de Neon: es una espera de otra categoría.
- **Railway:** ya no tiene free tier permanente, solo crédito de prueba; el plan Hobby son unos pocos
  euros al mes.
- **Fly.io, Koyeb y similares:** tienen asignaciones gratuitas pequeñas que cambian a menudo. Hay que
  mirar en el momento de desplegar si la instancia se suspende por inactividad.

Conclusión práctica: pagar unos euros al mes por un backend que no duerme vale más que un free tier que
hace esperar en la primera impresión. Si se va a un servicio que duerme, un ping periódico lo mitiga en
parte, pero no arregla el primer arranque tras un despliegue.

## Datos de la demo

El seed es el dataset de la demo, no datos de relleno: Nimbus Studio está escrito a mano para que se
lea como un proyecto real. Está descrito en el [README](../README.md) y en `src/prisma/seed.ts`.

Credenciales: `demo@taskflow.dev` / `Password123`, la misma contraseña para todos los usuarios. El
botón "Entrar como demo" de la pantalla de login entra con ellas sin teclear nada.

Dos cosas a tener en cuenta:

- **Las fechas son relativas al momento de sembrar.** Hay trabajo vencido, trabajo de esta semana y
  trabajo cerrado en los últimos 7 días, que es lo que leen las pantallas de resumen. Si la base se
  queda meses sin regenerar, esos contadores se van a cero y la demo se ve vacía.
- **Quien entra puede cambiar cosas**, porque el usuario demo es OWNER de Nimbus Studio. No hay rol de
  solo lectura en el modelo de permisos.

Las dos se resuelven con lo mismo: un **re-seed periódico** (un cron semanal, por ejemplo) que deje la
demo otra vez al día y limpia. Ya se puede: el cron necesita `SEED_ALLOW_REMOTE=1` en el entorno,
que es precisamente la guarda del punto 1.
