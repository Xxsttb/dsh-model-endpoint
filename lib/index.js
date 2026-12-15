/**
 * dsh-model-endpoint — Host half.
 *
 * Publishes every model this profile can reach as one OpenAI-compatible HTTP
 * endpoint. The listener is created here with `node:http`, so the bind address
 * is fully configurable: `127.0.0.1` keeps it private to this machine,
 * `0.0.0.0` (the default) publishes it to the local network, and a router or NAT
 * port forward makes the very same endpoint reachable from the public internet.
 * Callers pick a model through the request's `model` field, never by changing
 * the base URL. Omitted, `auto` and `default` walk an ordered route chain: the
 * followed selection, then each configured fallback in turn. A route that fails
 * before producing any output is skipped so the next one can answer.
 *
 * Completions are answered with `ctx.llm.stream()` — the same provider- and
 * model-neutral entry point the agent loop uses — so every model this profile
 * can already talk to is served without a second credential store.
 *
 * This file is AI-generated. See README.md.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import z from '@deepseek-ai/schemastery';
import {
    BlockAssembler,
    ReasoningEffortId,
    createAssistantMessage,
    createToolResultMessage,
    createUserMessage,
} from '@deepseek-ai/dsh-llm';

/** Default TCP port. Well clear of the Harness web UI on 19387. */
const DEFAULT_PORT = 8787;
/** Largest accepted request body. Long conversations are big; this still bounds memory. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Anonymous `created` stamp for synthetic model objects (2024-01-01T00:00:00Z). */
const MODEL_CREATED = 1704067200;
/** Synthetic source tag for every message this endpoint constructs. */
const ENDPOINT_SOURCE = { kind: 'model-endpoint' };
/** Bumped whenever the host advertises a new capability to the settings page. */
const REVISION = 2;

/**
 * Persisted settings. Every field is `.volatile()` so the settings page can
 * write it live and the listener can rebind without a reload.
 */
export const Config = z.object({
    /** Whether the HTTP listener runs at all. */
    enabled: z.boolean().default(true).volatile(),
    /** Bind address. `127.0.0.1` = this machine only, `0.0.0.0` = every interface. */
    host: z.string().default('0.0.0.0').volatile(),
    /** TCP port to listen on. */
    port: z.number().step(1).min(1).max(65535).default(DEFAULT_PORT).volatile(),
    /**
     * Bearer token clients must present. Empty means "no authentication" —
     * reasonable while bound to loopback, and the settings page warns when the
     * bind address is not loopback.
     */
    apiKey: z.string().default('').volatile(),
    /** Follow the model picked in chat and on the Models settings page. */
    followSelection: z.boolean().default(true).volatile(),
    /** Legacy single fallback provider, still read for older profiles. Prefer `fallbackModels`. */
    provider: z.string().default('').volatile(),
    /** Legacy single fallback model, still read for older profiles. Prefer `fallbackModels`. */
    model: z.string().default('').volatile(),
    /**
     * Ordered fallback routes, each written as `provider/model`. Automatic
     * requests try them in list order after the followed selection. Any number
     * may be selected; the first routable one wins and runtime failures move on
     * to the next as long as nothing has been shown to the caller yet.
     */
    fallbackModels: z.array(z.string()).default([]).volatile(),
    /** Reasoning effort override; empty keeps the selected model's own default. */
    reasoningEffort: z.string().default('').volatile(),
    /** Extra system prompt, applied only when a request carries no system message. */
    systemPrompt: z.string().default('').volatile(),
    /** `Access-Control-Allow-Origin` value, for browser-based clients. */
    corsOrigin: z.string().default('*').volatile(),
    /**
     * `max_tokens` used when a request omits it.
     *
     * `0` means "no ceiling of our own": the request goes upstream without a
     * `maxTokens` field, and whatever the provider considers its model's limit
     * is what applies. Anything else is a real cap.
     */
    defaultMaxTokens: z.number().step(1).min(0).max(200_000).default(8192).volatile(),
    /** Hard ceiling for one completion, including time spent streaming. */
    requestTimeoutMs: z.number().step(1).min(1_000).max(3_600_000).default(600_000).volatile(),
    /**
     * Master switch for handing this profile's tools to the calling model.
     *
     * The endpoint can lend the model the tools this Harness has registered, and
     * run them on its behalf. That is real capability, so it is off until asked
     * for, and even then only the individual tools switched on below are sent.
     */
    toolsEnabled: z.boolean().default(false).volatile(),
    /**
     * Which tools are lent out, by tool name. `true` exposes one; absent means
     * not exposed. Defaulting to "nothing exposed" keeps a fresh install from
     * handing out file, shell, or web access by accident.
     */
    toolSwitches: z.dict(z.boolean()).default({}).volatile(),
    /** How many model/tool round trips one request may take before it is cut off. */
    maxToolRounds: z.number().step(1).min(1).max(32).default(8).volatile(),
});

/** The only service this plugin needs before it can answer a request. */
export const inject = ['llm'];

/**
 * Read a config value that may be wrapped in a cosmokit volatile reference.
 * @param {unknown} value - raw field, possibly a `{ get() }` reference.
 * @returns {unknown} the current value.
 */
function unwrap(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}

/**
 * Project the volatile Config into a plain, detached snapshot.
 * @param {object} config - the plugin Config.
 * @returns {object} plain settings, safe to capture for one request generation.
 */
function snapshot(config) {
    const read = (key, fallback) => {
        const value = unwrap(config?.[key]);
        return value === undefined || value === null ? fallback : value;
    };
    const port = Math.floor(Number(read('port', DEFAULT_PORT)));
    const maxTokens = Math.floor(Number(read('defaultMaxTokens', 8192)));
    const timeoutMs = Math.floor(Number(read('requestTimeoutMs', 600_000)));
    const maxRounds = Math.floor(Number(read('maxToolRounds', 8)));
    const legacyProvider = String(read('provider', '')).trim();
    const legacyModel = String(read('model', '')).trim();
    let fallbackModels = readModelList(config?.fallbackModels);
    // Profiles saved by 1.0 stored one provider/model pair. Fold that legacy
    // pair into the list so upgrading never loses the configured fallback.
    if (fallbackModels.length === 0 && legacyProvider !== '' && legacyModel !== '') {
        fallbackModels = [`${legacyProvider}/${legacyModel}`];
    }
    return {
        enabled: read('enabled', true) !== false,
        host: String(read('host', '0.0.0.0')).trim() || '0.0.0.0',
        port: Number.isFinite(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT,
        apiKey: String(read('apiKey', '')).trim(),
        followSelection: read('followSelection', true) !== false,
        provider: legacyProvider,
        model: legacyModel,
        fallbackModels,
        reasoningEffort: String(read('reasoningEffort', '')).trim(),
        systemPrompt: String(read('systemPrompt', '')),
        corsOrigin: String(read('corsOrigin', '*')),
        defaultMaxTokens: Number.isFinite(maxTokens) && maxTokens >= 0 ? maxTokens : 8192,
        requestTimeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : 600_000,
        toolsEnabled: read('toolsEnabled', false) === true,
        toolSwitches: readSwitchMap(config?.toolSwitches),
        maxToolRounds: Number.isFinite(maxRounds) && maxRounds >= 1 ? Math.min(maxRounds, 32) : 8,
    };
}

/**
 * Project the volatile per-tool switch dictionary into plain booleans.
 *
 * A dict field is itself a volatile reference, and reading it yields the live
 * value object; anything that is not a dictionary of booleans is discarded
 * rather than guessed at.
 * @param {unknown} value - the raw `toolSwitches` field.
 * @returns {Record<string, boolean>} only the names explicitly switched on or off.
 */
function readSwitchMap(value) {
    const raw = unwrap(value);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const switches = {};
    for (const [name, entry] of Object.entries(raw)) {
        const flag = unwrap(entry);
        if (typeof flag === 'boolean') switches[name] = flag;
    }
    return switches;
}

/**
 * Project a list-of-strings config field into a trimmed, de-duplicated array.
 * @param {unknown} value - the raw field, possibly a `{ get() }` reference.
 * @returns {string[]} usable entries in their original order.
 */
function readModelList(value) {
    const raw = unwrap(value);
    if (!Array.isArray(raw)) return [];
    const entries = [];
    for (const entry of raw) {
        const item = unwrap(entry);
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (trimmed !== '' && !entries.includes(trimmed)) entries.push(trimmed);
    }
    return entries;
}

/**
 * Whether a bind address is confined to this machine.
 * @param {string} host - configured bind address.
 * @returns {boolean} true for loopback-only binds.
 */
function isLoopbackHost(host) {
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '::ffff:127.0.0.1';
}

/**
 * Whether an IPv4 address belongs to a private, locally reachable range.
 *
 * Link-local (169.254/16, usually an unconfigured adapter), benchmark
 * (198.18/15, often a TUN proxy), CGNAT and public addresses are excluded: a
 * URL built from those is noise or misleading in the settings page.
 * @param {string} address - dotted IPv4 address.
 * @returns {boolean} true for 10/8, 172.16/12 and 192.168/16.
 */
function isPrivateIPv4(address) {
    const parts = address.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    if (parts[0] === 10) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return parts[0] === 192 && parts[1] === 168;
}

/**
 * Every private IPv4 address of this machine, for display and for building
 * LAN URLs. 192.168/16 comes first because that is the common home/office LAN.
 * @returns {string[]} a de-duplicated, ordered address list.
 */
function lanAddresses() {
    const found = new Set();
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
            if (entry.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address)) found.add(entry.address);
        }
    }
    const rank = (address) => (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2);
    return [...found].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {number} status - HTTP status code.
 * @param {unknown} body - JSON-serializable payload.
 * @param {Record<string, string>} [headers] - extra headers to merge in.
 * @returns {void}
 */
function sendJson(response, status, body, headers = {}) {
    if (response.writableEnded) return;
    const text = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        ...headers,
    });
    response.end(text);
}

/**
 * Write one OpenAI-shaped error.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {number} status - HTTP status code.
 * @param {string} message - human-readable detail.
 * @param {string} [code] - machine-readable code.
 * @param {Record<string, string>} [headers] - extra headers to merge in.
 * @returns {void}
 */
function sendError(response, status, message, code = 'invalid_request_error', headers = {}) {
    sendJson(response, status, { error: { message, type: code, param: null, code } }, headers);
}

/**
 * An HTTP status paired with an OpenAI error code, thrown from inside the
 * request pipeline and rendered by {@link failRequest}.
 */
class ApiFailure extends Error {
    /**
     * @param {number} status - HTTP status code.
     * @param {string} code - machine-readable OpenAI error code.
     * @param {string} message - human-readable detail.
     */
    constructor(status, code, message) {
        super(message);
        this.name = 'ApiFailure';
        this.status = status;
        this.code = code;
    }
}

/**
 * Map a thrown value onto an HTTP response.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {unknown} error - whatever the pipeline threw.
 * @param {Record<string, string>} headers - CORS headers to preserve.
 * @returns {void}
 */
function failRequest(response, error, headers) {
    if (error instanceof ApiFailure) {
        sendError(response, error.status, error.message, error.code, headers);
        return;
    }
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = error instanceof Error ? error.message : String(error);
    const byCode = {
        MISSING_CREDENTIAL: [401, 'invalid_api_key'],
        INVALID_CREDENTIAL: [401, 'invalid_api_key'],
        AUTH: [401, 'invalid_api_key'],
        RATE_LIMIT: [429, 'rate_limit_exceeded'],
        QUOTA: [402, 'insufficient_quota'],
        ACCOUNT_QUOTA: [402, 'insufficient_quota'],
        CONTEXT_WINDOW_EXCEEDED: [400, 'context_length_exceeded'],
        NO_ADAPTER: [503, 'model_unavailable'],
        UNSUPPORTED_REASONING_EFFORT: [400, 'invalid_request_error'],
        // This one is this endpoint's own code, not a Harness failure code: the
        // model looped on borrowed tools until the round limit stopped it. 409
        // rather than 5xx because nothing upstream broke — the request was
        // answered as far as this endpoint is willing to answer it, and the
        // caller's own retry policy, not the provider's, decides what next.
        TOOL_ROUND_LIMIT: [409, 'tool_round_limit'],
        // Every model in an automatic fallback chain failed. 503 tells the
        // caller none of this profile's routes can answer right now.
        ALL_MODELS_FAILED: [503, 'all_models_failed'],
    };
    const [status, errorCode] = byCode[code] ?? [502, 'upstream_error'];
    sendError(response, status, message, errorCode, headers);
}

/**
 * Read a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} request - the incoming request.
 * @returns {Promise<object>} the parsed body object.
 * @throws {ApiFailure} on an oversized body, a malformed body, or a read error.
 */
async function readJsonBody(request) {
    const declared = Number(request.headers['content-length'] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        throw new ApiFailure(413, 'request_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    }
    const parts = [];
    let size = 0;
    for await (const part of request) {
        size += part.length;
        if (size > MAX_BODY_BYTES) {
            throw new ApiFailure(413, 'request_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
        }
        parts.push(part);
    }
    if (size === 0) throw new ApiFailure(400, 'invalid_request_error', 'Request body is empty.');
    let parsed;
    try {
        parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch (error) {
        throw new ApiFailure(400, 'invalid_request_error', `Request body is not valid JSON: ${error.message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ApiFailure(400, 'invalid_request_error', 'Request body must be a JSON object.');
    }
    return parsed;
}

/**
 * CORS headers for a configured origin.
 * @param {string} origin - the `corsOrigin` setting.
 * @returns {Record<string, string>} headers to attach to every response.
 */
function corsHeaders(origin) {
    return {
        'access-control-allow-origin': origin === '' ? '*' : origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, x-api-key',
        'access-control-max-age': '600',
    };
}

/**
 * Length-checked comparison of a presented key against the configured one.
 * @param {string} expected - configured key.
 * @param {string} presented - key taken from the request.
 * @returns {boolean} whether the request may proceed.
 */
function keyMatches(expected, presented) {
    if (expected.length === 0) return true;
    if (presented.length !== expected.length) return false;
    let diff = 0;
    for (let index = 0; index < expected.length; index += 1) {
        diff |= expected.charCodeAt(index) ^ presented.charCodeAt(index);
    }
    return diff === 0;
}

/**
 * Extract the presented bearer token from either accepted header.
 * @param {import('node:http').IncomingMessage} request - the incoming request.
 * @returns {string} the presented key, or an empty string.
 */
function presentedKey(request) {
    const authorization = request.headers.authorization ?? '';
    if (typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')) {
        return authorization.slice(7).trim();
    }
    const header = request.headers['x-api-key'];
    return typeof header === 'string' ? header.trim() : '';
}

/**
 * Split an OpenAI model id into an explicit provider route and a model id.
 * @param {string} value - a `provider/model` or bare `model` identifier.
 * @returns {{ provider: string, model: string } | undefined} the split, when explicit.
 */
function splitModelId(value) {
    const at = value.indexOf('/');
    if (at <= 0 || at === value.length - 1) return undefined;
    return { provider: value.slice(0, at), model: value.slice(at + 1) };
}

/**
 * Read a message's `content` as plain text.
 * @param {unknown} content - a string, a content-part array, or undefined.
 * @returns {string} the concatenated text.
 */
function contentToText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .filter((text) => text !== '')
        .join('\n');
}

/**
 * Convert a user message's `content` into Harness content blocks.
 * @param {unknown} content - a string or an array of OpenAI content parts.
 * @param {number} index - the message position, for error messages.
 * @returns {object[]} text blocks.
 * @throws {ApiFailure} when a content part is not text.
 */
function toContentBlocks(content, index) {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (content === undefined || content === null) return [];
    if (!Array.isArray(content)) {
        throw new ApiFailure(400, 'invalid_request_error', `messages[${index}].content must be a string or an array.`);
    }
    const blocks = [];
    for (const part of content) {
        const type = typeof part === 'string' ? 'text' : part?.type;
        if (type !== 'text' && type !== 'input_text') {
            throw new ApiFailure(
                400,
                'unsupported_content',
                `messages[${index}].content part type "${String(type)}" is not supported; this endpoint serves text-only models.`,
            );
        }
        blocks.push({ type: 'text', text: typeof part === 'string' ? part : typeof part.text === 'string' ? part.text : '' });
    }
    return blocks;
}

/**
 * Convert one OpenAI chat message into a Harness request message.
 * @param {object} message - one entry of the request's `messages` array.
 * @param {number} index - its position, for error messages.
 * @returns {object} a frozen Harness message.
 * @throws {ApiFailure} for an unsupported role or malformed content.
 */
function toHarnessMessage(message, index) {
    const role = message?.role;
    if (role === 'system' || role === 'developer') {
        // The Harness folds a system message into the request's `system` field;
        // keeping it in the history would duplicate the prompt.
        return createUserMessage({ content: [{ type: 'text', text: contentToText(message.content) }], source: ENDPOINT_SOURCE });
    }
    if (role === 'user') {
        return createUserMessage({ content: toContentBlocks(message.content, index), source: ENDPOINT_SOURCE });
    }
    if (role === 'assistant') {
        const content = [];
        const text = contentToText(message.content);
        if (text !== '') content.push({ type: 'text', text });
        for (const call of message.tool_calls ?? []) {
            const name = call?.function?.name;
            if (typeof name !== 'string' || name === '') {
                throw new ApiFailure(400, 'invalid_request_error', `messages[${index}].tool_calls[].function.name is required.`);
            }
            content.push({
                type: 'tool-call',
                id: typeof call.id === 'string' && call.id !== '' ? call.id : `call_${randomUUID()}`,
                name,
                arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : '{}',
            });
        }
        if (content.length === 0) content.push({ type: 'text', text: '' });
        return createAssistantMessage({ content, source: { provider: 'model-endpoint', model: 'client' } });
    }
    if (role === 'tool') {
        const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
        if (callId === '') {
            throw new ApiFailure(400, 'invalid_request_error', `messages[${index}].tool_call_id is required for the tool role.`);
        }
        return createToolResultMessage({
            callId,
            content: [{ type: 'text', text: contentToText(message.content) }],
            isError: false,
        });
    }
    throw new ApiFailure(400, 'invalid_request_error', `messages[${index}].role "${String(role)}" is not supported.`);
}

/**
 * Convert OpenAI tool definitions into Harness tool schemas.
 * @param {unknown} tools - the request's `tools` array.
 * @returns {object[] | undefined} Harness schemas, or undefined when tools are absent.
 * @throws {ApiFailure} for a malformed tool definition.
 */
function toToolSchemas(tools) {
    if (tools === undefined || tools === null) return undefined;
    if (!Array.isArray(tools)) throw new ApiFailure(400, 'invalid_request_error', 'tools must be an array.');
    const schemas = [];
    for (const tool of tools) {
        const fn = tool?.type === 'function' ? tool.function : tool;
        const name = fn?.name;
        if (typeof name !== 'string' || name === '') {
            throw new ApiFailure(400, 'invalid_request_error', 'Every tool needs a function name.');
        }
        schemas.push({
            name,
            description: typeof fn.description === 'string' ? fn.description : '',
            parameters: typeof fn.parameters === 'object' && fn.parameters !== null ? fn.parameters : { type: 'object', properties: {} },
        });
    }
    return schemas;
}

/**
 * Read the tool schemas this profile has registered, as a model would see them.
 *
 * `schemas()` returns the global view — every tool any loaded plugin registered,
 * projected onto the model-facing fields. That projection is a fresh object, so
 * the `deferLoading` marker can be dropped here: the adapters in this
 * composition reject deferred loading, and by this point every schema is loaded
 * anyway.
 *
 * The Harness does not record which plugin registered a given tool, so these
 * rows carry a name and a description and nothing about their origin.
 * @param {object | undefined} tools - the `tools` service, if mounted.
 * @returns {{ name: string, description: string, parameters: object }[]} schemas sorted by name.
 */
function visibleTools(tools) {
    if (tools === undefined) return [];
    let rows;
    try {
        rows = tools.schemas();
    } catch {
        return [];
    }
    if (!Array.isArray(rows)) return [];
    const schemas = [];
    for (const row of rows) {
        const name = typeof row?.name === 'string' ? row.name : '';
        if (name === '') continue;
        schemas.push({
            name,
            description: typeof row.description === 'string' ? row.description : '',
            parameters: row.parameters !== null && typeof row.parameters === 'object' && !Array.isArray(row.parameters)
                ? row.parameters
                : { type: 'object', properties: {} },
        });
    }
    return schemas.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Decide how a request's own tools and this endpoint's tools combine.
 *
 * They never combine. A request that defines its own functions keeps them and
 * the endpoint lends nothing, because a model that mixed the two would leave
 * the caller holding half a turn: the endpoint runs the tools it lends, and the
 * caller is the only party that can run the tools it defined itself.
 * @param {object | undefined} tools - the `tools` service, if mounted.
 * @param {object} settings - a settings snapshot.
 * @param {object[] | undefined} requested - schemas the caller defined itself.
 * @returns {{ lent: object[], maxRounds: number }} the tool plan for this request.
 */
function toolPlan(tools, settings, requested) {
    const none = { send: [], lent: new Set(), maxRounds: 1 };
    if (requested !== undefined && requested.length > 0) return { ...none, send: requested };
    if (!settings.toolsEnabled) return none;
    const switches = settings.toolSwitches;
    const lent = visibleTools(tools).filter((schema) => switches[schema.name] === true);
    if (lent.length === 0) return none;
    return {
        send: lent,
        lent: new Set(lent.map((schema) => schema.name)),
        maxRounds: Math.max(1, settings.maxToolRounds),
    };
}

/**
 * Flatten a tool result into the text a model reads back on the next round.
 * @param {object} result - a `ctx.tools.execute` result.
 * @returns {string} the textual content, or a placeholder when there is none.
 */
function toolResultText(result) {
    const content = Array.isArray(result?.content) ? result.content : [];
    const parts = [];
    for (const block of content) {
        if (typeof block === 'string') parts.push(block);
        else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    if (parts.length > 0) return parts.join('\n');
    return result?.isError === true ? 'The tool failed.' : 'The tool returned no content.';
}

/**
 * Run one model-requested tool call through this profile's own registry.
 *
 * This is the whole point of the tool switches: the call is executed by the
 * Harness, with whatever authority the tool already has, which is why each tool
 * has to be switched on deliberately.
 * @param {object} tools - the `tools` service.
 * @param {{ id: string, name: string, arguments: string }} call - the requested call.
 * @param {AbortSignal} signal - cancellation for this completion.
 * @returns {Promise<{ text: string, isError: boolean }>} what to feed back to the model.
 */
async function runToolCall(tools, call, signal) {
    const raw = typeof call.arguments === 'string' ? call.arguments.trim() : '';
    let args;
    try {
        args = raw === '' ? {} : JSON.parse(raw);
    } catch {
        return { text: `Error: the arguments for "${call.name}" are not valid JSON, so it was not run.`, isError: true };
    }
    try {
        const result = await tools.execute({ name: call.name, arguments: args, callId: call.id, signal });
        return { text: toolResultText(result), isError: result?.isError === true };
    } catch (error) {
        return { text: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
}

/**
 * Add one round's token counts to the running total.
 * @param {object | undefined} total - the accumulated usage.
 * @param {object | undefined} next - this round's usage.
 * @returns {object | undefined} the new total.
 */
function mergeUsage(total, next) {
    if (next === undefined || next === null) return total;
    const base = total ?? {};
    const add = (key) => {
        const left = Number.isFinite(base[key]) ? base[key] : 0;
        const right = Number.isFinite(next[key]) ? next[key] : 0;
        return left + right;
    };
    return {
        inputTokens: add('inputTokens'),
        outputTokens: add('outputTokens'),
        cacheReadTokens: add('cacheReadTokens'),
        cacheWriteTokens: add('cacheWriteTokens'),
        reasoningTokens: add('reasoningTokens'),
    };
}

/**
 * Run a chat turn to its end, executing the tools this endpoint lends.
 *
 * Each round is one full model call. When the model asks only for tools this
 * endpoint lent, they run here and the conversation continues with their
 * results. Anything else ends the turn and comes back to the caller, which is
 * the only party that can act on it.
 * @param {object} ctx - the plugin context.
 * @param {object} deps - resolved services and settings.
 * @param {object} options - the base `ctx.llm.stream` options.
 * @param {{ send: object[], lent: Set<string>, maxRounds: number }} plan - the tool plan.
 * @param {object} sink - callbacks for incremental output: text, reasoning, toolCall.
 * @returns {Promise<object>} the turn outcome: text, toolCalls, finish, usage, failed.
 */
async function driveRounds(deps, options, plan, sink) {
    const messages = [...options.messages];
    let text = '';
    let usage;
    // Whether the caller has already been shown any part of this turn. Once
    // true, a failing route can no longer be swapped for another one.
    let delivered = false;
    const roundOneOptions = plan.send.length === 0 ? { ...options, messages } : { ...options, messages, tools: plan.send };
    for (let round = 0; round < plan.maxRounds; round += 1) {
        const assembler = new BlockAssembler();
        const owned = new Set();
        const foreign = new Set();
        const announced = new Set();
        const held = new Map();
        const emitCall = (chunk) => {
            const first = !announced.has(chunk.index);
            announced.add(chunk.index);
            delivered = true;
            sink.toolCall?.({ index: chunk.index, id: chunk.id, name: chunk.name, argumentsDelta: chunk.argumentsDelta, first });
        };
        const flushHeld = (index, isOwned) => {
            const buffer = held.get(index);
            held.delete(index);
            if (isOwned || buffer === undefined) return;
            for (const item of buffer) emitCall(item);
        };
        let reason;
        let roundUsage;
        const roundOptions = round === 0
            ? roundOneOptions
            : plan.send.length === 0
                ? { ...options, messages }
                : { ...options, messages, tools: plan.send };
        try {
            for await (const chunk of deps.ctx.llm.stream(roundOptions)) {
                switch (chunk.type) {
                    case 'text-delta':
                        assembler.push(chunk);
                        text += chunk.text;
                        if (chunk.text !== '') delivered = true;
                        sink.text?.(chunk.text);
                        break;
                    case 'reasoning-delta':
                        assembler.push(chunk);
                        if (chunk.text !== '') delivered = true;
                        sink.reasoning?.(chunk.text);
                        break;
                    case 'tool-call-delta': {
                        assembler.push(chunk);
                        const index = chunk.index;
                        if (owned.has(index)) break;
                        if (foreign.has(index)) {
                            emitCall(chunk);
                            break;
                        }
                        const named = typeof chunk.name === 'string' && chunk.name !== '';
                        if (named) {
                            const isOwned = plan.lent.has(chunk.name);
                            if (isOwned) owned.add(index);
                            else foreign.add(index);
                            flushHeld(index, isOwned);
                            if (!isOwned) emitCall(chunk);
                            break;
                        }
                        const buffer = held.get(index);
                        if (buffer === undefined) held.set(index, [chunk]);
                        else buffer.push(chunk);
                        break;
                    }
                    case 'usage':
                        assembler.push(chunk);
                        roundUsage = chunk.usage;
                        break;
                    case 'finish':
                        assembler.push(chunk);
                        reason = chunk.reason;
                        break;
                    default:
                        assembler.push(chunk);
                        break;
                }
            }
        } catch (error) {
            // A thrown adapter error is the same failed attempt as an error
            // finish reason; returning it lets the caller try the next route.
            return {
                text,
                toolCalls: [],
                finish: { kind: 'error' },
                usage,
                failed: {
                    message: error instanceof Error ? error.message : String(error),
                    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
                },
                visible: delivered,
            };
        }
        // A call that never announced a name cannot be attributed to a lent
        // tool, so it belongs to the caller.
        for (const index of [...held.keys()]) {
            foreign.add(index);
            flushHeld(index, false);
        }
        usage = mergeUsage(usage, roundUsage ?? assembler.usage);
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
            return { text, toolCalls: [], finish: reason, usage, failed: reason.failure ?? { message: 'The model call failed.' }, visible: delivered };
        }
        const blocks = assembler.blocks();
        const calls = blocks
            .filter((block) => block.type === 'tool-call')
            .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments }));
        const lent = calls.filter((call) => plan.lent.has(call.name));
        const others = calls.filter((call) => !plan.lent.has(call.name));
        if (others.length > 0 || lent.length === 0) {
            return { text, toolCalls: others, finish: reason, usage, failed: undefined };
        }
        if (round + 1 >= plan.maxRounds) {
            return {
                text,
                toolCalls: [],
                finish: reason,
                usage,
                failed: { message: `The model kept calling tools past the ${plan.maxRounds}-round limit, so the turn was cut off.`, code: 'TOOL_ROUND_LIMIT' },
                visible: delivered,
            };
        }
        messages.push(createAssistantMessage({
            content: blocks,
            source: { provider: options.provider, model: options.model },
        }));
        for (const call of lent) {
            const outcome = await runToolCall(deps.tools, call, options.signal);
            sink.toolResult?.(call, outcome);
            messages.push(createToolResultMessage({
                callId: call.id,
                content: [{ type: 'text', text: outcome.text }],
                isError: outcome.isError,
            }));
        }
    }
    return { text, toolCalls: [], finish: { kind: 'stop' }, usage, failed: undefined };
}

/**
 * Read the model the profile is currently using, from the service that both the
 * chat picker and the Models settings page write to.
 * @param {object | undefined} service - the `agentDefaultModel` service, if mounted.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined} the selection.
 */
function selectedRoute(service) {
    if (service === undefined) return undefined;
    try {
        const selection = service.currentSelection();
        if (typeof selection?.provider === 'string' && typeof selection?.model === 'string' && selection.model !== '') {
            return {
                provider: selection.provider,
                model: selection.model,
                ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: String(selection.reasoningEffort) }),
            };
        }
    } catch {
        // A missing or misbehaving service must never break the endpoint.
    }
    return undefined;
}

/**
 * Enumerate every routable model.
 * @param {object} ctx - the plugin context.
 * @returns {Promise<{ provider: string, id: string, name: string }[]>} catalog rows.
 */
async function catalog(ctx) {
    const rows = [];
    for (const provider of ctx.llm.listProviders()) {
        try {
            for (const model of await ctx.llm.listModels(provider.id)) {
                rows.push({ provider: provider.id, id: model.id, name: model.name || model.id });
            }
        } catch {
            // A provider that cannot enumerate is simply absent from the catalog.
        }
    }
    return rows;
}

/**
 * List the reasoning efforts one model accepts.
 *
 * The settings page turns this into a dropdown, so a user never has to know
 * that effort ids are provider vocabulary: whatever the model declares is what
 * the dropdown offers, and nothing else can be selected.
 * @param {object} ctx - the plugin context.
 * @param {string} provider - the provider id to inspect.
 * @param {string} model - the model id to inspect.
 * @returns {Promise<object>} the declared efforts, or an empty list with a reason.
 */
async function effortsFor(ctx, provider, model) {
    if (provider === '' || model === '') {
        return { provider, model, efforts: [] };
    }
    try {
        const info = await ctx.llm.resolveModelInfo(provider, model);
        const efforts = (info?.reasoning?.efforts ?? [])
            .filter((effort) => typeof effort?.id === 'string' && effort.id !== '')
            .map((effort) => ({
                id: effort.id,
                name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id,
            }));
        const defaultEffort = info?.reasoning?.defaultEffort;
        return {
            provider,
            model,
            efforts,
            ...(typeof defaultEffort === 'string' && defaultEffort !== '' ? { defaultEffort } : {}),
        };
    } catch (error) {
        // An unreachable model simply declares nothing; the dropdown then offers
        // only "model default", which is exactly right for a model that cannot
        // be asked.
        return {
            provider,
            model,
            efforts: [],
            reason: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * Decide which provider and model a request should use.
 *
 * Precedence: an explicit `model` in the request, then the profile's current
 * selection (chat picker or Models page), then this endpoint's own settings.
 * @param {object} ctx - the plugin context.
 * @param {object} settings - a settings snapshot.
 * @param {object | undefined} service - the `agentDefaultModel` service, if mounted.
 * @param {unknown} requested - the request's `model` field.
 * @param {AbortSignal} signal - cancellation for metadata lookups.
 * @returns {Promise<object>} the resolved route, with a `source` tag.
 * @throws {ApiFailure} when nothing routable can be found.
 */
function fallbackRoutes(settings) {
    const routes = [];
    for (const entry of settings.fallbackModels ?? []) {
        const split = splitModelId(entry);
        if (split === undefined) continue;
        const provider = split.provider.trim();
        const model = split.model.trim();
        if (provider === '' || model === '') continue;
        if (routes.some((route) => route.provider === provider && route.model === model)) continue;
        routes.push({ provider, model, source: 'fallback' });
    }
    return routes;
}

async function resolveRoute(ctx, settings, service, requested, signal) {
    const wanted = typeof requested === 'string' ? requested.trim() : '';
    const explicit = wanted !== '' && wanted.toLowerCase() !== 'auto' && wanted.toLowerCase() !== 'default';
    const selection = selectedRoute(service);
    const candidates = [];
    const push = (candidate) => {
        if (candidates.some((entry) => entry.provider === candidate.provider && entry.model === candidate.model)) return;
        candidates.push(candidate);
    };
    if (explicit) {
        const split = splitModelId(wanted);
        if (split !== undefined) push({ ...split, source: 'request' });
        if (selection !== undefined && selection.model === wanted) {
            push({ provider: selection.provider, model: selection.model, source: 'request' });
        }
        for (const row of await catalog(ctx)) {
            if (row.id === wanted) push({ provider: row.provider, model: row.id, source: 'request' });
        }
    } else {
        // Ordered chain for automatic requests: the followed selection first,
        // then every configured fallback in the order the user arranged them.
        // With follow turned off, the fallbacks are pinned routes; the selection
        // still acts as a last resort so a fresh profile with no fallbacks keeps
        // serving whatever is picked in chat.
        if (settings.followSelection && selection !== undefined) push({ ...selection, source: 'selection' });
        for (const route of fallbackRoutes(settings)) push(route);
        if (selection !== undefined) push({ ...selection, source: 'selection' });
    }

    const failures = [];
    for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        try {
            await ctx.llm.resolveModelInfo(candidate.provider, candidate.model, signal);
            // Only automatic requests carry the rest of the chain. An explicit
            // model must be served by that model or fail; silently answering
            // with another one would mislabel the reply.
            return explicit ? candidate : { ...candidate, alternatives: candidates.slice(index + 1) };
        } catch (error) {
            failures.push(`${candidate.provider}/${candidate.model}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (explicit) {
        throw new ApiFailure(404, 'model_not_found', `No routable model matches "${wanted}". Try GET /v1/models.`);
    }
    throw new ApiFailure(
        503,
        'model_unavailable',
        candidates.length === 0
            ? 'No model is selected in this profile and none is configured on the endpoint settings page.'
            : `No configured model is routable. ${failures.join(' | ')}`,
    );
}

/**
 * Pick the reasoning effort to send, honouring only efforts the model declares.
 * @param {object} ctx - the plugin context.
 * @param {object} route - the resolved route.
 * @param {unknown} requested - the request's `reasoning_effort`, if any.
 * @param {object} settings - a settings snapshot.
 * @param {AbortSignal} signal - cancellation for metadata lookups.
 * @returns {Promise<string | undefined>} an accepted effort id, or undefined.
 */
async function resolveEffort(ctx, route, requested, settings, signal) {
    const wanted = String(requested ?? route.reasoningEffort ?? settings.reasoningEffort ?? '').trim();
    if (wanted === '' || wanted === 'none') return undefined;
    try {
        const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal);
        const efforts = info?.reasoning?.efforts ?? [];
        if (efforts.some((effort) => effort.id === wanted)) return wanted;
    } catch {
        // An unresolvable metadata read simply drops the effort.
    }
    return undefined;
}

/**
 * Map a Harness finish reason onto an OpenAI `finish_reason`.
 * @param {object} reason - the finish reason from the chunk stream.
 * @returns {string} the OpenAI finish reason.
 */
function finishReason(reason) {
    switch (reason?.kind) {
        case 'tool-calls':
            return 'tool_calls';
        case 'max-tokens':
            return 'length';
        case 'stop':
        default:
            return 'stop';
    }
}

/**
 * Map a Harness token usage onto OpenAI's usage object.
 * @param {object | undefined} usage - the assembler's usage, if the adapter reported any.
 * @returns {object} an OpenAI usage object.
 */
function openAiUsage(usage) {
    const prompt = Number(usage?.inputTokens ?? 0);
    const completion = Number(usage?.outputTokens ?? 0);
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: Number(usage?.totalTokens ?? prompt + completion),
    };
}

/**
 * Build the `ctx.llm.stream` options for one chat request.
 * @param {object} route - the resolved route.
 * @param {object} input - the parsed request body.
 * @param {object} settings - a settings snapshot.
 * @param {string | undefined} effort - the accepted reasoning effort.
 * @param {AbortSignal} signal - cancellation for this completion.
 * @param {object[]} send - the exact tool schemas to put on the wire.
 * @returns {object} options accepted by `ctx.llm.stream`.
 * @throws {ApiFailure} for malformed messages or content parts.
 */
function streamOptions(route, input, settings, effort, signal, send) {
    const messages = input.messages.map((message, index) => toHarnessMessage(message, index));
    const hasSystem = input.messages.some((message) => message?.role === 'system' || message?.role === 'developer');
    const system = hasSystem ? '' : settings.systemPrompt;
    const requested = Number(input.max_tokens ?? input.max_completion_tokens);
    // A request's own `0` means the same thing as the setting's: no ceiling of
    // ours. Only a positive number is a cap, so `maxTokens` stays absent and the
    // provider's own model limit is what applies.
    const cap = Number.isFinite(requested) && requested >= 0 ? Math.floor(requested) : settings.defaultMaxTokens;
    const temperature = Number.isFinite(input.temperature) ? input.temperature : undefined;
    const stop = typeof input.stop === 'string' ? [input.stop] : Array.isArray(input.stop) ? input.stop.filter((value) => typeof value === 'string') : undefined;
    return {
        provider: route.provider,
        model: route.model,
        messages,
        signal,
        ...(cap >= 1 ? { maxTokens: cap } : {}),
        ...(system.trim() === '' ? {} : { system }),
        ...(send.length === 0 ? {} : { tools: send }),
        ...(temperature === undefined ? {} : { temperature }),
        ...(stop === undefined || stop.length === 0 ? {} : { stop }),
        ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
    };
}

/**
 * Answer one chat completion, streaming or not.
 * @param {object} deps - resolved services and settings.
 * @param {import('node:http').IncomingMessage} request - the incoming request.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {Record<string, string>} headers - CORS headers.
 * @returns {Promise<void>} after the response is complete.
 */
async function handleChat(deps, request, response, headers) {
    const { ctx, settings, service } = deps;
    const input = await readJsonBody(request);
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
        throw new ApiFailure(400, 'invalid_request_error', 'messages must be a non-empty array.');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`no completion within ${settings.requestTimeoutMs} ms`));
    }, settings.requestTimeoutMs);
    // Stop consuming a provider that is still talking to nobody: a browser
    // closing its tab fires `close` on both the request and the response.
    const onClose = () => {
        if (!response.writableEnded) controller.abort(new Error('client disconnected'));
    };
    request.on('close', onClose);
    response.on('close', onClose);
    try {
        let first;
        try {
            first = await resolveRoute(ctx, settings, service, input.model, controller.signal);
        } catch (error) {
            // A disconnect or timeout during metadata lookup is an abort, not a
            // reason to report that no model is routable.
            if (controller.signal.aborted) throw controller.signal.reason ?? error;
            throw error;
        }
        const chain = first.alternatives === undefined ? [first] : [first, ...first.alternatives];
        const requestedTools = toToolSchemas(input.tools);
        const plan = toolPlan(deps.tools, settings, requestedTools);
        const streaming = input.stream === true;
        const failures = [];
        for (let attempt = 0; attempt < chain.length; attempt += 1) {
            const route = chain[attempt];
            const last = attempt === chain.length - 1;
            if (controller.signal.aborted) {
                failures.push(`${route.provider}/${route.model}: ${timedOut ? `no completion within ${settings.requestTimeoutMs} ms` : 'client disconnected'}`);
                break;
            }
            if (attempt > 0) {
                // A fallback promoted at runtime must still be routable now;
                // settings or provider state may have changed during the wait.
                try {
                    await ctx.llm.resolveModelInfo(route.provider, route.model, controller.signal);
                } catch (error) {
                    failures.push(`${route.provider}/${route.model}: ${error instanceof Error ? error.message : String(error)}`);
                    continue;
                }
            }
            const effort = await resolveEffort(ctx, route, input.reasoning_effort, settings, controller.signal);
            const options = streamOptions(route, input, settings, effort, controller.signal, plan.send);
            const modelLabel = `${route.provider}/${route.model}`;
            if (streaming) {
                const outcome = await streamChat(deps, options, modelLabel, plan, response, headers, { allowRetry: !last });
                if (outcome.ok) return;
                failures.push(`${modelLabel}: ${outcome.message}`);
                // Output already reached the caller, or the caller went away:
                // another route cannot continue this turn honestly.
                if (outcome.visible || outcome.aborted) return;
            } else {
                const outcome = await completeChat(deps, options, modelLabel, plan, response, headers, !last);
                if (outcome.ok) return;
                failures.push(`${modelLabel}: ${outcome.message}`);
                if (outcome.aborted) {
                    failRequest(response, Object.assign(new Error(outcome.message), { code: outcome.code }), headers);
                    return;
                }
            }
        }
        // Every route failed before showing anything. Report the combined
        // history so the caller can see which model said what.
        const detail = failures.length === 0 ? 'No model is available.' : failures.join(' | ');
        const error = new Error(`No model answered. ${detail}`);
        if (chain.length > 1) error.code = 'ALL_MODELS_FAILED';
        failRequest(response, error, headers);
    } finally {
        clearTimeout(timeout);
        request.off('close', onClose);
        response.off('close', onClose);
    }
}

/**
 * Run a completion to the end and answer with one JSON body.
 * @param {object} deps - resolved services and settings.
 * @param {object} options - `ctx.llm.stream` options.
 * @param {string} modelLabel - the `provider/model` label echoed to the client.
 * @param {{ send: object[], lent: Set<string>, maxRounds: number }} plan - the tool plan.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {Record<string, string>} headers - CORS headers.
 * @returns {Promise<void>} after the response is complete.
 */
async function completeChat(deps, options, modelLabel, plan, response, headers, allowRetry = false) {
    const outcome = await driveRounds(deps, options, plan, {});
    if (outcome.failed !== undefined) {
        return {
            ok: false,
            message: outcome.failed.message ?? 'The model call failed.',
            code: outcome.failed.code,
            // Non-streaming callers see nothing until the JSON body is sent,
            // so a failed attempt is always safe to retry on another route.
            visible: false,
            aborted: outcome.finish?.kind === 'aborted' || options.signal?.aborted === true,
        };
    }
    const toolCalls = outcome.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
    }));
    sendJson(
        response,
        200,
        {
            id: `chatcmpl-${randomUUID()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: modelLabel,
            choices: [
                {
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: outcome.text,
                        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
                    },
                    finish_reason: toolCalls.length === 0 ? finishReason(outcome.finish) : 'tool_calls',
                },
            ],
            usage: openAiUsage(outcome.usage),
        },
        headers,
    );
    return { ok: true };
}

/**
 * Stream a completion as server-sent events.
 * @param {object} deps - resolved services and settings.
 * @param {object} options - `ctx.llm.stream` options.
 * @param {string} modelLabel - the `provider/model` label echoed to the client.
 * @param {{ send: object[], lent: Set<string>, maxRounds: number }} plan - the tool plan.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {Record<string, string>} headers - CORS headers.
 * @returns {Promise<void>} after the stream is closed.
 */
async function streamChat(deps, options, modelLabel, plan, response, headers, { allowRetry = false } = {}) {
    if (!response.headersSent) {
        response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
            ...headers,
        });
    }
    // The completion id stays the same when a fallback continues this stream.
    const id = response.__dshStreamId ?? (response.__dshStreamId = `chatcmpl-${randomUUID()}`);
    const created = response.__dshStreamCreated ?? (response.__dshStreamCreated = Math.floor(Date.now() / 1000));
    // Heartbeat comments keep proxies and NAT tables from treating a long
    // reasoning pause as a dead connection. One timer services the whole turn.
    const heartbeat = setInterval(() => {
        if (!response.writableEnded) response.write(': keep-alive\n\n');
    }, 15_000);
    heartbeat.unref?.();
    const emit = (payload) => {
        if (response.writableEnded) return;
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const envelope = (delta, finish, usage) => ({
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelLabel,
        choices: [{ index: 0, delta, finish_reason: finish ?? null, ...(usage === undefined ? {} : { usage }) }],
    });
    if (!response.__dshStreamGreeted) {
        response.__dshStreamGreeted = true;
        emit(envelope({ role: 'assistant', content: '' }, null));
    }
    let visible = 0;
    let failed;
    const sink = {
        text: (chunk) => {
            visible += chunk.length;
            emit(envelope({ content: chunk }, null));
        },
        reasoning: (chunk) => {
            visible += chunk.length;
            emit(envelope({ reasoning_content: chunk }, null));
        },
        toolCall: (call) => {
            emit(
                envelope(
                    {
                        tool_calls: [
                            {
                                index: call.index,
                                ...(call.first ? { id: call.id, type: 'function' } : {}),
                                function: {
                                    ...(call.name === undefined || call.name === '' ? {} : { name: call.name }),
                                    arguments: call.argumentsDelta,
                                },
                            },
                        ],
                    },
                    null,
                ),
            );
        },
    };
    let outcome;
    try {
        outcome = await driveRounds(deps, options, plan, sink);
    } catch (error) {
        failed = { message: error instanceof Error ? error.message : String(error), code: error?.code };
    }
    if (outcome !== undefined && outcome.failed !== undefined) failed = outcome.failed;
    if (failed !== undefined) {
        const visibleOutput = visible > 0 || outcome?.visible === true;
        const reason = options.signal?.reason;
        // A caller that closed its connection is not owed an error frame; a
        // timeout is still reported on the open stream.
        const clientGone = reason instanceof Error && reason.message === 'client disconnected';
        // A route that failed before saying anything can still be replaced by
        // another fallback; the caller of this function decides that. Nothing
        // more is written here, so the next route continues the same stream.
        clearInterval(heartbeat);
        if (allowRetry && !visibleOutput && !clientGone && !options.signal?.aborted) {
            return { ok: false, message: failed.message ?? 'The model call failed.', code: failed.code, visible: false, aborted: false };
        }
        if (!clientGone) {
            const detail = visibleOutput ? `The stream ended early: ${failed.message}` : failed.message;
            emit({ error: { message: detail, type: failed.code ?? 'upstream_error', code: failed.code ?? null, param: null } });
            response.write('data: [DONE]\n\n');
        }
        if (!response.writableEnded) response.end();
        return { ok: false, message: failed.message ?? 'The model call failed.', code: failed.code, visible: visibleOutput, aborted: clientGone };
    }
    if (outcome !== undefined) {
        if (outcome.toolCalls.length > 0) emit(envelope({}, 'tool_calls', openAiUsage(outcome.usage)));
        else emit(envelope({}, finishReason(outcome.finish), openAiUsage(outcome.usage)));
    }
    clearInterval(heartbeat);
    response.write('data: [DONE]\n\n');
    response.end();
    return { ok: true };
}

/**
 * List every routable model, plus the one this endpoint currently defaults to.
 * @param {object} ctx - the plugin context.
 * @param {object} settings - a settings snapshot.
 * @param {object | undefined} service - the `agentDefaultModel` service, if mounted.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @param {Record<string, string>} headers - CORS headers.
 * @param {string | undefined} requestedId - a specific model id when serving `/v1/models/<id>`.
 * @returns {Promise<void>} after the response is complete.
 * @throws {ApiFailure} when a specifically requested model is not in the catalog.
 */
async function handleModels(ctx, settings, service, response, headers, requestedId) {
    const rows = await catalog(ctx);
    const selection = selectedRoute(service);
    const fallbacks = fallbackRoutes(settings);
    const entries = [];
    const seen = new Set();
    const push = (id, owner) => {
        if (seen.has(id)) return;
        seen.add(id);
        entries.push({ id, object: 'model', created: MODEL_CREATED, owned_by: owner });
    };
    if (selection !== undefined && rows.some((row) => row.provider === selection.provider && row.id === selection.model)) {
        push(`${selection.provider}/${selection.model}`, selection.provider);
    }
    for (const row of rows) push(`${row.provider}/${row.id}`, row.provider);
    for (const row of rows) {
        if (!rows.some((other) => other.id === row.id && other.provider !== row.provider)) push(row.id, row.provider);
    }
    for (const route of fallbacks) push(`${route.provider}/${route.model}`, route.provider);
    const data = requestedId === undefined ? entries : entries.filter((entry) => entry.id === requestedId);
    if (requestedId !== undefined && data.length === 0) {
        throw new ApiFailure(404, 'model_not_found', `No model named "${requestedId}". Try GET /v1/models.`);
    }
    sendJson(response, 200, { object: 'list', data }, headers);
}

/**
 * Describe this endpoint for `/` and `/health`.
 * @param {object} ctx - the plugin context.
 * @param {object} settings - a settings snapshot.
 * @param {object | undefined} service - the `agentDefaultModel` service, if mounted.
 * @param {number | undefined} boundPort - the live port, when the listener is up.
 * @param {object | undefined} tools - the `tools` service, if mounted.
 * @returns {object} a status document.
 */
function healthDocument(ctx, settings, service, boundPort, tools) {
    const selection = selectedRoute(service);
    const port = boundPort ?? settings.port;
    const loopback = isLoopbackHost(settings.host);
    const address = lanAddresses()[0];
    const switched = Object.values(settings.toolSwitches).filter((flag) => flag === true).length;
    const fallbacks = fallbackRoutes(settings).map((route) => ({ provider: route.provider, model: route.model }));
    const primary = settings.followSelection && selection !== undefined
        ? { provider: selection.provider, model: selection.model, source: 'selection' }
        : fallbacks.length > 0
            ? { ...fallbacks[0], source: 'fallback' }
            : selection !== undefined
                ? { provider: selection.provider, model: selection.model, source: 'selection' }
                : null;
    const wildcard = settings.host === '0.0.0.0' || settings.host === '::';
    return {
        status: boundPort === undefined ? 'stopped' : 'ok',
        object: 'dsh.model_endpoint',
        revision: REVISION,
        model: primary,
        fallbacks,
        routing: {
            automatic: [
                ...(settings.followSelection && selection !== undefined ? [{ provider: selection.provider, model: selection.model, source: 'selection' }] : []),
                ...fallbacks.map((route) => ({ ...route, source: 'fallback' })),
                ...(!settings.followSelection && selection !== undefined ? [{ provider: selection.provider, model: selection.model, source: 'selection' }] : []),
            ],
            explicit: 'any catalog model by provider/model or a unique bare id',
        },
        bind: { host: settings.host, port, baseUrl: `http://${settings.host}:${port}/v1` },
        reachableFrom: {
            thisMachine: `http://127.0.0.1:${port}/v1`,
            localNetwork: loopback || address === undefined ? null : `http://${address}:${port}/v1`,
            lanUrls: loopback ? [] : lanAddresses().map((ip) => `http://${ip}:${port}/v1`),
            publicInternet: loopback ? null : 'this port, through your router or NAT forward',
        },
        authentication: settings.apiKey === '' ? 'none' : 'bearer',
        lanAddresses: lanAddresses(),
        providers: ctx.llm.listProviders().map((provider) => provider.id),
        tools: {
            available: tools === undefined ? 0 : visibleTools(tools).length,
            enabled: settings.toolsEnabled,
            switchedOn: switched,
            maxRounds: settings.maxToolRounds,
        },
        hint: 'POST /v1/chat/completions with any OpenAI-compatible client. Pick a model with the "model" field; omit it or send "auto" to follow the configured chain.',
    };
}

/**
 * Route one request.
 * @param {object} deps - resolved services and settings.
 * @param {import('node:http').IncomingMessage} request - the incoming request.
 * @param {import('node:http').ServerResponse} response - the response to fill.
 * @returns {Promise<void>} after the response is complete.
 */
async function handleRequest(deps, request, response) {
    const { ctx, settings, service } = deps;
    const headers = corsHeaders(settings.corsOrigin);
    if (request.method === 'OPTIONS') {
        response.writeHead(204, headers);
        response.end();
        return;
    }
    const pathname = new URL(request.url ?? '/', 'http://endpoint.invalid').pathname.replace(/\/+$/, '') || '/';
    const known = pathname === '/' || pathname === '/health' || pathname === '/v1/models' || pathname === '/v1/chat/completions' || pathname.startsWith('/v1/models/');
    if (!known) {
        throw new ApiFailure(404, 'not_found', `No route for ${request.method} ${pathname}. This endpoint serves /v1/models and /v1/chat/completions.`);
    }
    if (pathname === '/' || pathname === '/health') {
        const document = healthDocument(ctx, settings, service, deps.bound?.port, deps.tools);
        sendJson(response, document.status === 'ok' ? 200 : 503, document, headers);
        return;
    }
    if (!keyMatches(settings.apiKey, presentedKey(request))) {
        throw new ApiFailure(401, 'invalid_api_key', 'Missing or invalid API key. Send it as "Authorization: Bearer <key>".');
    }
    if (pathname === '/v1/models') {
        if (request.method !== 'GET') throw new ApiFailure(405, 'method_not_allowed', 'Use GET /v1/models.');
        await handleModels(ctx, settings, service, response, headers, undefined);
        return;
    }
    if (pathname.startsWith('/v1/models/')) {
        if (request.method !== 'GET') throw new ApiFailure(405, 'method_not_allowed', 'Use GET /v1/models/<id>.');
        await handleModels(ctx, settings, service, response, headers, decodeURIComponent(pathname.slice('/v1/models/'.length)));
        return;
    }
    if (request.method !== 'POST') throw new ApiFailure(405, 'method_not_allowed', 'Use POST /v1/chat/completions.');
    await handleChat(deps, request, response, headers);
}

/**
 * Mount the endpoint, rebinding it whenever a setting changes.
 * @param {object} ctx - the plugin context.
 * @param {object} config - the plugin Config.
 * @returns {void}
 */
export function apply(ctx, config) {
    // This plugin ships its own settings page, so suppress the generated form.
    ctx.inject(['settings'], (child) => {
        child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
    });

    const bound = { port: undefined };
    let service;
    let tools;
    let live;
    let queue = Promise.resolve();
    let generation = 0;

    ctx.inject(['agentDefaultModel'], (child) => {
        service = child.agentDefaultModel;
        child.effect(() => () => {
            service = undefined;
        });
    });

    ctx.inject(['tools'], (child) => {
        tools = child.tools;
        child.effect(() => () => {
            tools = undefined;
        });
    });

    const settingsNow = () => snapshot(config);
    const activePort = () => live?.port;

    // A same-origin status route on the Harness web server, so the settings page
    // can show what is live without reaching across to the endpoint's own port
    // (which may be bound to a different interface, or not be up at all).
    ctx.inject(['webServer'], (child) => {
        child.effect(() => {
            const dispose = child.webServer.register({
                kind: 'prefix',
                path: '/plugins/model-endpoint',
                handler: async (request, response) => {
                    const settings = settingsNow();
                    const url = new URL(request.url ?? '/', 'http://dsh.internal');
                    const document = {
                        ok: true,
                        ...healthDocument(ctx, settings, service, activePort(), tools),
                    };
                    if (url.pathname.endsWith('/models')) {
                        document.catalog = await catalog(ctx);
                    }
                    if (url.pathname.endsWith('/tools')) {
                        // Every registered tool with its switch state, so the page
                        // can offer the whole surface without a second round trip.
                        document.toolList = visibleTools(tools).map((schema) => ({
                            name: schema.name,
                            description: schema.description,
                            enabled: settings.toolSwitches[schema.name] === true,
                        }));
                    }
                    if (url.pathname.endsWith('/efforts')) {
                        // Default to what the endpoint would actually serve, so
                        // the page can populate the dropdown before a provider
                        // and model have been chosen explicitly.
                        const fallbacks = fallbackRoutes(settings);
                        const selection = selectedRoute(service);
                        const fallback = settings.followSelection && selection !== undefined
                            ? { provider: selection.provider, model: selection.model }
                            : fallbacks[0] ?? selection ?? { provider: '', model: '' };
                        document.efforts = await effortsFor(
                            ctx,
                            url.searchParams.get('provider') ?? fallback.provider,
                            url.searchParams.get('model') ?? fallback.model,
                        );
                    }
                    sendJson(response, 200, document);
                },
            });
            return () => {
                dispose();
            };
        }, 'dsh-model-endpoint: status route');
    });

    const stop = async () => {
        const current = live;
        live = undefined;
        bound.port = undefined;
        if (current === undefined) return;
        try {
            await current.close();
        } catch (error) {
            ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)));
        }
    };

    const start = async (mine) => {
        const settings = settingsNow();
        await stop();
        if (!settings.enabled) {
            ctx.logger?.info?.('dsh-model-endpoint: disabled, no listener started.');
            return;
        }
        const server = createServer((request, response) => {
            const deps = { ctx, settings: settingsNow(), service, tools, bound };
            handleRequest(deps, request, response).catch((error) => {
                ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)));
                if (response.headersSent) {
                    if (!response.writableEnded) response.end();
                    return;
                }
                failRequest(response, error, corsHeaders(deps.settings.corsOrigin));
            });
        });
        server.on('clientError', (_error, socket) => {
            if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        });
        if (mine !== generation) {
            server.close();
            return;
        }
        try {
            await new Promise((resolve, reject) => {
                const onError = (error) => {
                    server.off('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.off('error', onError);
                    resolve();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(settings.port, settings.host);
            });
        } catch (error) {
            ctx.logger?.warn?.(new Error(`dsh-model-endpoint: cannot bind ${settings.host}:${settings.port} — ${error instanceof Error ? error.message : String(error)}`));
            return;
        }
        if (mine !== generation) {
            // A newer restart arrived while this socket was binding. Close it
            // without waiting for keep-alive clients to drain.
            server.close();
            server.closeAllConnections?.();
            return;
        }
        const port = server.address();
        const actualPort = typeof port === 'object' && port !== null ? port.port : settings.port;
        live = {
            port: actualPort,
            close: () => new Promise((resolve) => {
                server.close(() => resolve());
                // Keep-alive sockets would otherwise hold the old listener open
                // and block the rebind that follows a settings change.
                server.closeAllConnections?.();
            }),
        };
        bound.port = actualPort;
        const unsafe = settings.apiKey === '' && !isLoopbackHost(settings.host);
        ctx.logger?.info?.(
            `dsh-model-endpoint: listening on http://${settings.host}:${bound.port}/v1${unsafe ? ' — WARNING: reachable off this machine with no API key set.' : ''}`,
        );
    };

    const restart = () => {
        generation += 1;
        const mine = generation;
        queue = queue.then(() => start(mine), () => start(mine));
        return queue;
    };

    ctx.effect(() => {
        void restart();
        return () => {
            generation += 1;
            void stop();
        };
    }, 'dsh-model-endpoint: http listener');

    // Volatile settings change at any time; rebind so the listener follows them.
    ctx.on('loader/volatile-update', () => {
        void restart();
    });
}
