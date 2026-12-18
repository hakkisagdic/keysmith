# keysmith as a server container (Coolify)

A container that serves only HTTP sources (`tokenrouter`, `tokenrouter-2`: free models) behind
the usual OpenAI-compatible `/v1` endpoints. Every secret comes from environment variables; none
is written into the image or the repo. CLI adapters, ollama, local-router, keyflipd and the macOS
Keychain are not part of it and are never configured.

At start `deploy/server/entrypoint.js` writes `/data/config/config.json` from the environment
(client keys stored as SHA-256 hashes, provider keys as `{env:NAME}` references) and runs
`keysmith serve`. A missing required variable stops the container with a one-line message that
names the variable, never a value.

## Environment variables (enter these in Coolify)

| Name | Required | What it is / where the value comes from |
|---|---|---|
| `TOKENROUTER_API_KEY` | yes | API key of the first tokenrouter account; the owner creates it in the tokenrouter dashboard. |
| `TOKENROUTER_API_KEY_2` | no | API key of the second tokenrouter account (adds source `tokenrouter-2`); left empty, only one source is served. |
| `KEYSMITH_CLIENT_KEY_WARP` | yes | The key Warp sends to this gateway (at least 24 characters). The owner generates it, e.g. `openssl rand -hex 24`, and enters the same value in Warp. Any other `KEYSMITH_CLIENT_KEY_<NAME>` adds another client key labelled `<name>`. |
| `KEYSMITH_WARP_PER_DAY` | no | Requests per day for the Warp key (default 200). |
| `KEYSMITH_WARP_PER_MINUTE` | no | Requests per minute for the Warp key (default 10). |
| `KEYSMITH_TOKENROUTER_MODELS` | no | Comma list of free model ids to serve; default `deepseek/deepseek-v4.1-flash-1214-free,z-ai/glm-5.3-flash-free`. Take new ids from tokenrouter's price table. |
| `PORT` | no | Listen port, default 8787 (the compose file fixes 8787). |

The Warp key gets `usdPerMonth: 0.01`: keysmith refuses `0`, and 0.01 is the smallest cap it
accepts. The sources are free, so nothing is spent.

## Model names

Clients address `tokenrouter/<model>` or `tokenrouter-2/<model>`, for example
`tokenrouter/z-ai/glm-5.3-flash-free`. `GET /v1/models` lists exactly the pinned models. Both
`Authorization: Bearer <key>` and `x-api-key: <key>` work. `/healthz` needs no key.

## Deploy

1. In Coolify create a Docker Compose resource from this repository, compose file
   `deploy/coolify/docker-compose.yml`, and enter the variables above (Coolify's environment tab).
2. Attach the public domain to the `keysmith` service on port 8787 in Coolify.
3. Deploy. The container is healthy when `GET /healthz` answers 200 (Docker health check built in).
4. Check: `curl -H "Authorization: Bearer $KEY" https://<your-domain>/v1/models` lists the pinned models; a wrong key gets 401.

The compose file caps the container at 0.5 CPU and 512 MB (the server also runs a live product);
raise `cpus` / `mem_limit` there if needed. Usage logs live in the `keysmith-data` volume.

## Roll back

Coolify keeps earlier deployments: open the resource, pick the previous deployment and redeploy
it. A bad variable is fixed in the environment tab and the resource restarted. To stop serving at
once, stop the resource; nothing else depends on it.

## Local check (Linux image on a Mac)

    docker build -t keysmith-server .
    docker run --rm -p 8787:8787 -e TOKENROUTER_API_KEY=dummy-FAKE -e KEYSMITH_CLIENT_KEY_WARP=ks_FAKE-client-0123456789 keysmith-server

Never use a real key for this check.
