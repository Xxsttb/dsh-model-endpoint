# dsh-model-endpoint

**English** | [中文](README.md)

Publishes the model your DeepSeek Harness profile is already using as an
**OpenAI-compatible HTTP endpoint**.

Point any OpenAI client — the `openai` SDK, LangChain, Cline, a shell script,
another Harness instance — at the base URL this plugin prints, and it answers
with whichever model you have selected in chat or on the Models settings page.
No second credential store, no extra configuration on the client side beyond a
base URL.

Because the listener is created by the plugin itself (not by the Harness web
server), the bind address is yours to choose: `127.0.0.1` keeps it on this
machine, `0.0.0.0` publishes it to your LAN, and the same port behind a router
or NAT forward is reachable from the public internet. **Nothing in the request
path depends on which of those three topologies you use.**

---

## What it does

| | |
|---|---|
| `GET /v1/models` | Lists every model this profile can route, as `provider/model` and as a bare id when unambiguous. |
| `GET /v1/models/<id>` | One model object, or `404 model_not_found`. |
| `POST /v1/chat/completions` | OpenAI chat completions, streaming (SSE) and non-streaming. |
| `GET /health` | Live bind state, reachability per topology, auth mode, current model. |
| `GET /` | The same document as `/health`. |

Also served, on the Harness web server rather than this endpoint:

| | |
|---|---|
| `GET /plugins/model-endpoint` | The same status document, same-origin, for the settings page. |
| `GET /plugins/model-endpoint/models` | The status document plus the reachable-model catalog. |
| `GET /plugins/model-endpoint/efforts?provider=&model=` | The reasoning efforts that route declares, for the settings dropdown. |
| `GET /plugins/model-endpoint/tools` | Every registered tool with its switch state, for the settings page. |

### Model resolution

The endpoint answers with, in order of precedence:

1. **The `model` field of the request**, whenever it names any routable model — not
   only the currently selected one. Both `provider/model` and a bare model id are
   accepted, so one base URL can switch models per request.
2. **When no model is named** (field omitted, or `auto` / `default`), the
   **automatic chain** is tried: with *Follow the selected model* on, the profile's
   current selection leads and the ordered fallback list follows; with it off, the
   fallback list goes first and the current selection is the last resort. Any
   failure on the chain (unavailable model, upstream error, …) moves on to the next
   entry until one answers. Only when every candidate fails does the endpoint
   return `503 model_unavailable`, naming each failed candidate and why.

Fallback models form an **ordered list**: keep adding `provider/model` entries from
the same dropdown; each row has a rank with move-up, move-down and remove. Entries
are tried in your order and persisted as `fallbackModels: string[]`. A single
legacy `provider`/`model` pair saved by 1.0 is folded into the list for
compatibility; saving the list from the settings page clears the legacy fields.

### Reasoning effort

`reasoning_effort` is honoured only when the served model actually declares that
effort; otherwise the model's own default applies. This is why an unknown effort
degrades quietly instead of failing the request. The setting on the plugin's page
supplies a default for requests that omit the field.

Both the fallback model list and the reasoning effort are dropdowns, not free-text
fields. They are filled from the same catalog the Models settings page reads, so
what you can pick is exactly what this profile can route to, and the effort list
belongs to the model that currently leads the automatic chain. A value already
stored that is no longer offered — a provider that went offline, an effort its
model stopped declaring — stays in the dropdown labelled `not listed` rather than
being silently rewritten.

### Status document

`/health` (and `GET /`) returns, besides the bind facts: `revision` (config
document revision, currently `2`), `model` (the primary model with
`source: selection | fallback`), `fallbacks` (the ordered list), `routing.automatic`
(the actual automatic-chain order, matching the settings preview) and
`routing.explicit`, plus `reachableFrom.lanUrls` and `lanAddresses` (private IPv4
addresses of this machine, `192.168.*` first).

### Streaming

`POST /v1/chat/completions` with `"stream": true` answers with SSE. Text arrives
as `delta.content`, reasoning as `delta.reasoning_content` (the extension
DeepSeek clients already understand), and tool calls as the usual indexed
`delta.tool_calls`. A keep-alive comment is sent while the model is thinking, so
proxies do not time the connection out. Usage is reported in a final chunk
carried with the terminal `finish_reason`.

### Tool calling

Two different things are called "tool calling" here, and they compose.

**Caller-supplied tools.** `tools` is forwarded to the model, tool calls come
back on both the streaming and non-streaming paths, and `role: "tool"` messages
are accepted on the way in. The endpoint never executes a tool it was handed by
a request — those belong to the caller, and the call is returned with
`finish_reason: "tool_calls"` for the caller to run. Function calling therefore
works with clients that rely on it.

**Borrowed tools.** The endpoint can also lend the model the tools *this
Harness* has registered, run them itself, and feed the results back — a full
model/tool round trip inside one request. That is real capability over this
machine, so it is **off by default** and, once on, only the individual tools
switched on are sent. See [Borrowed tools](#borrowed-tools).

A request that supplies its own `tools` never receives borrowed ones. Mixing
them would hand the caller back calls it cannot run.

---

## Borrowed tools

Settings → **Model endpoint** → **Lend this profile's tools to the model**.

When it is on, every tool the Harness has registered is listed by name with its
own switch. Only switched-on tools are sent to the model. When the model calls
one, the endpoint executes it through the Harness tool runtime, appends the
result, and asks the model again — up to **Max tool rounds** (default `8`).
A turn that hits the limit is cut off with `409 tool_round_limit` rather than
being retried forever.

Above the switches, **Select all** turns every listed tool on in one write and
**Clear all** turns them off, so a long tool list does not have to be clicked
one row at a time. Both write the same `toolSwitches` dictionary the individual
switches write.

**Granularity, stated honestly.** The switches are **per tool, not per plugin**.
The Harness registry records a tool's name, description, and parameters; it does
not record which plugin registered it, and the scope a tool is registered under
is the calling agent's, not the plugin's. A per-plugin switch would therefore
require guessing at attribution this plugin cannot observe. Per-tool is finer
than per-plugin and fails closed, so that is what is offered.

Some tools run code, read or write files, or reach the network. Switch on the
ones you would be willing to run yourself for an unauthenticated caller — and if
the listener is reachable beyond `127.0.0.1`, set an API key as well.

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"List the files in the workspace."}]}'
```

The model decides whether to call a borrowed tool; nothing forces it.

---

## Install

From a checkout, or from a packed tarball:

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-model-endpoint
# or
pnpm pack --pack-destination dist
dsh plugin --profile desktop add /absolute/path/to/dist/dsh-model-endpoint-1.1.0.tgz
```

The plugin mounts itself, starts its listener, and adds a **Model endpoint** page
under Settings. Nothing else is required — the Harness exposes no inbound HTTP
API of its own, so this plugin owns its listener end to end.

Verify:

```sh
curl http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/v1/models
```

Uninstall:

```sh
dsh plugin --profile desktop remove dsh-model-endpoint
```

### Two things worth knowing

**Install with `dsh plugin add`, not by hand.** Editing the profile manifest
yourself leaves the running process with a stale module-resolution table: the
plugin loads as a *dead row* — present in the composition, never activated, no
error anywhere — until the process restarts. This is not specific to this plugin.

**Never install a plugin with `link:` and later replace it with a tarball.**
pnpm removes the old `node_modules` entry, and on Windows it follows the reparse
point, which empties the source directory the link pointed at. Install one way
and stay there.

---

## Settings

Settings → **Model endpoint**.

| Field | Default | Meaning |
|---|---|---|
| Run the endpoint | on | Turn the listener off without uninstalling. |
| Bind address | `0.0.0.0` | Listens on every interface by default so other machines on the LAN can use `http://<LAN IP>:8787/v1`; `127.0.0.1` keeps it local. |
| Port | `8787` | The port clients connect to. |
| API key | empty | When set, clients send `Authorization: Bearer <key>`. |
| Follow the selected model | on | The automatic chain starts with whatever is picked in chat or on the Models page, then the fallback list. Off: the fallback list goes first, the current selection is the last resort. |
| Fallback models | empty | An ordered chain — add several, move up, move down, remove — chosen from the models this profile can actually reach. Tried in order, moving to the next on any failure; persisted as `fallbackModels: string[]`. |
| Reasoning effort | model default | Only applied when the served model declares it. The dropdown lists exactly the efforts declared by the model that currently leads the automatic chain, plus that model's own default. |
| Extra system prompt | empty | Prepended only for requests that carry no system message of their own. |
| Default max output tokens | `8192` | Applied when a request omits `max_tokens`. `0` means no ceiling of this endpoint's own — the request goes out without a `maxTokens` field and the provider applies its model's own limit. |
| Request timeout (ms) | `600000` | Upper bound for one completion, including streaming. |
| Allowed browser origin | `*` | Sent as `Access-Control-Allow-Origin`. |
| Lend this profile's tools | off | Hand the model the Harness tools switched on below, and run them here. |
| (per tool) | off | One switch per registered tool. Only tools that are on are sent. |
| Max tool rounds | `8` | Model/tool round trips one request may take before it is cut off. |

The **API key** row has a **Generate** button that fills the field with a fresh
48-character key drawn from a 62-symbol alphabet with rejection sampling (about
286 bits, no `+`/`/`/`=` to escape and no look-alike pairs). It only fills the
field — press **Save** to apply it, and copy it out first, because this field is
the only place it is stored.

Every field is live: change one and the listener rebinds on its own. The status
block above the fields shows the **actual** bound port and the addresses this
machine is reachable at, read from the running listener rather than echoed back
from the form.

### Security

Leave the API key empty only while bound to `127.0.0.1`. The settings page warns
when the endpoint is bound beyond this machine without a key, because in that
configuration **anyone who can reach the port can spend this profile's model
quota**. API keys are compared in constant time.

There is no TLS. If you expose this to the public internet, terminate TLS at
your reverse proxy, or keep the connection inside a tunnel — either way the
endpoint itself speaks plain HTTP.

---

## Connecting a client

Any OpenAI-compatible client:

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="unused")
client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "hello"}],
)
```

`model: "auto"` (or `"default"`, or omitting the field) means "use whatever this
profile has selected". Any non-empty string works as the API key when
authentication is off.

With `curl`:

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"hello"}],"stream":true}'
```

### Reaching it from another machine

1. Set **Bind address** to `0.0.0.0` and give the endpoint an **API key**.
2. Read the **Local network** URL from the status block — that is this machine's
   address on your LAN, with the port already filled in.
3. From the internet, forward that port on your router to this machine and use
   your public address. The endpoint needs no knowledge of the forward; a request
   that arrives is a request that is answered.

If the Host log says the listener could not bind, the port is taken or the bind
address does not exist on this machine. The settings page surfaces this as
"Unknown" status rather than silently pretending to run.

---

## Errors

Errors use OpenAI's envelope:

```json
{"error": {"message": "...", "type": "invalid_request_error", "code": "model_not_found"}}
```

| Status | Code | Cause |
|---|---|---|
| 400 | `invalid_request_error` | Malformed message, role, tool, or body. |
| 400 | `unsupported_content` | A non-text content part. This endpoint serves text-only models. |
| 401 | `invalid_api_key` | Missing or wrong bearer token. |
| 404 | `not_found` | No such route. |
| 404 | `model_not_found` | The requested `model` is not routable. |
| 405 | `method_not_allowed` | Wrong method for a known route. |
| 409 | `tool_round_limit` | The model kept calling borrowed tools past **Max tool rounds**. |
| 413 | `request_too_large` | Body above 8 MiB, or an oversized input. |
| 429 | `rate_limit_exceeded` | Upstream provider rate limit. |
| 429 | `insufficient_quota` | Upstream quota exhausted. |
| 500 | `upstream_error` | The model call failed without a more specific code. |
| 503 | `model_unavailable` | Nothing routable could be resolved. |

Upstream failures keep the Harness's own classification, so `AUTH`,
`RATE_LIMIT`, `QUOTA`, `ACCOUNT_QUOTA` and `CONTEXT_WINDOW_EXCEEDED` arrive as
the codes above rather than being flattened into one generic error.

---

## Layout

```
cordis.patch.yml    profile entry: id `model-endpoint` — also its settings namespace
lib/index.js        Host half: the HTTP listener and the OpenAI translation
lib/client.js       Client half: the settings page
locale/{en,zh}.json display metadata for the plugin list
icon.svg            plugin icon
```

The profile entry id in `cordis.patch.yml` is load-bearing: the settings service
addresses a plugin by its entry id, so the settings namespace and the id must
match. Changing one without the other detaches the settings page.

---

## Development

Syntax check both halves:

```sh
ELECTRON_RUN_AS_NODE=1 "/path/to/DeepSeek Harness" --check lib/index.js
ELECTRON_RUN_AS_NODE=1 "/path/to/DeepSeek Harness" --check lib/client.js
```

Pack:

```sh
pnpm pack --pack-destination dist
```

The Host half is ESM and imports `@deepseek-ai/schemastery` and
`@deepseek-ai/dsh-llm`. Both resolve through the Harness installation, so the
package declares them as peer dependencies and `node_modules/` stays out of the
repository.

---

## AI-generated

Everything in this repository was generated by an AI assistant, at the request
of the repository owner:

- the Host half (`lib/index.js`), including every request handler, the OpenAI
  translation layer, and the listener lifecycle;
- the Client half (`lib/client.js`), including the settings page, its styles,
  the capsule switches, the random-key generator, and the English and Chinese
  copy;
- the settings page's extra-system-prompt field and its empty default — the
  endpoint deliberately injects nothing of its own, so a client's own system
  message survives untouched;
- this README, the plugin manifest, `cordis.patch.yml`, and `icon.svg`;
- every code comment in every file.

It was written against DeepSeek Harness `0.2.0-rc.2` by reading that
installation's own source, and verified live against a running profile: the
listener binds, `/v1/models` enumerates the profile's providers,
`/v1/chat/completions` streams real completions, and the settings page reads and
writes through the settings service. The borrowed-tool loop was verified against
a harness that drives the Host half with a fake tool registry, covering a tool
that runs, a tool that fails, a call named only on a later delta, malformed
arguments, a model loop that hits the round limit, and a caller-supplied tool
that must never be mixed with a borrowed one.

It is not copied from any existing plugin. It may still contain mistakes, and it
is offered without warranty. Read it before you expose it to a network.

---

## License

MIT — see [LICENSE](LICENSE).
