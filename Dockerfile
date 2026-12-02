# One image, two services.
#
# Web and worker run the same build and differ only in their start command, which is set
# per service in Railway. Building twice would let the two drift apart — and the pair
# that must never disagree about a price is exactly this pair, because the worker writes
# what the web process previewed.
FROM node:24-alpine

RUN apk add --no-cache openssl

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json* ./

RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Generate the Prisma client into the image, not at boot.
#
# The web service used to run `prisma generate && prisma migrate deploy` before starting,
# so it produced its own client on every boot and the image never needed one. The worker
# ran neither — so it imported `db.server.ts`, found no generated client, and crashed on
# every deploy with "@prisma/client did not initialize yet". Build succeeded, deploy
# succeeded, process died.
#
# Generating here is also the right split on its own terms. `generate` produces code and
# belongs to the build; `migrate` changes a database and belongs to exactly one service at
# deploy time. Bundling them into one `setup` script is what tied a build step to the web
# service's start command.
RUN npx prisma generate

RUN npm run build

# The default is the web service: migrate, then serve. The worker overrides it with
# `node --enable-source-maps build/scripts/worker.js` (`npm run worker` runs the same).
#
# Each container runs one `node` process and nothing else (#1200). This used to be
# `npm run docker-start`, which kept two npm processes resident beside the server for the
# container's whole life, and the worker went through `tsx`, which added a launcher, an
# esbuild service and a TypeScript loader. Idle, that was about half of each container's
# memory, and memory held around the clock is most of what Railway bills. So the build
# bundles the worker and the migration script into `build/scripts/` (`npm run
# build:scripts`), and `exec` replaces the shell with the server. react-router-serve and
# the worker both handle SIGTERM themselves, which they must as PID 1.
#
# Only the web service migrates. Two services racing the same migration on deploy is a
# lock fight at best and a half-applied schema at worst, and the worker's command never
# reaches it.
CMD ["sh", "-c", "node build/scripts/migrate.js && exec ./node_modules/.bin/react-router-serve ./build/server/index.js"]
