/**
 * dsh-image-tool — browser half.
 *
 * Contributes the bundle's configuration block on the Plugins page: the
 * Images API endpoint, the model, and the API key. Values live on the Host
 * (endpoint and model in the profile's volatile configuration, key in its own
 * file), so this half only reads and writes `/plugins/dsh-image-tool/api`.
 *
 * Plain ES2022 + React.createElement: no JSX, no CSS imports, no runtime
 * `@deepseek-ai/*` value imports — the shell provides `react` only.
 */
import React from "react";

export const name = "dsh-image-tool";

/** Client services this half uses; the slot service comes from the shell. */
export const inject = ["slots"];

const PREFIX = "/plugins/dsh-image-tool/api";
const STYLE_ID = "dsh-image-tool/style";

const CSS = `
.dsh-image-tool-settings { display: flex; flex-direction: column; gap: 12px; padding: 2px 0 6px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.dsh-image-tool-field { display: flex; flex-direction: column; gap: 4px; }
.dsh-image-tool-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 18px; }
.dsh-image-tool-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-image-tool-action { height: 18px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-text); font-family: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.dsh-image-tool-action:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 2px; }
.dsh-image-tool-action:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.dsh-image-tool-input { box-sizing: border-box; width: 100%; height: 28px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 26px; outline: none; }
.dsh-image-tool-input::placeholder { color: var(--dsw-alias-label-dimmed); }
.dsh-image-tool-input:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.dsh-image-tool-input:disabled { opacity: 0.5; cursor: default; }
.dsh-image-tool-note { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dsh-image-tool-note-error { color: var(--dsw-alias-state-error-primary); }
.dsh-image-tool-footer { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.dsh-image-tool-save { height: 28px; padding: 0 14px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-family: inherit; font-size: 13px; cursor: pointer; transition: filter 250ms ease-out; }
.dsh-image-tool-save:hover:not(:disabled) { filter: brightness(1.06); }
.dsh-image-tool-save:disabled { opacity: 0.45; cursor: default; }
`;

/** Inject the card stylesheet once per page. */
function injectStyles() {
	if (document.querySelector(`style[data-plugin="${STYLE_ID}"]`) !== null) return;
	const style = document.createElement("style");
	style.dataset.plugin = STYLE_ID;
	style.textContent = CSS;
	document.head.appendChild(style);
}

/** Human-readable message for any thrown value. */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Read the Host's settings state.
 * @returns the JSON payload of `GET /config`.
 */
async function readConfig() {
	const response = await fetch(`${PREFIX}/config`);
	const payload = await response.json();
	if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
	return payload;
}

/**
 * Apply one settings mutation and answer the new state.
 * @param method - HTTP method.
 * @param path - route below {@link PREFIX}.
 * @param body - JSON body, omitted for DELETE.
 * @returns the new payload.
 */
async function mutate(method, path, body) {
	const response = await fetch(`${PREFIX}${path}`, {
		method,
		...(body === undefined ? {} : {
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	});
	const payload = await response.json();
	if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
	return payload;
}

/** One labelled control row: label, optional action, input, optional note. */
function Field(props) {
	const input = React.createElement("input", {
		id: props.id,
		className: "dsh-image-tool-input",
		value: props.value,
		disabled: props.disabled,
		placeholder: props.placeholder,
		type: props.type ?? "text",
		spellCheck: false,
		autoComplete: props.autoComplete ?? "off",
		"aria-label": props.label,
		title: props.hint,
		onChange: (event) => props.onChange(event.target.value),
	});
	return React.createElement("div", { className: "dsh-image-tool-field" },
		React.createElement("div", { className: "dsh-image-tool-head" },
			React.createElement("label", { className: "dsh-image-tool-label", htmlFor: props.id }, props.label),
			props.action ?? null),
		input,
		props.note === undefined ? null : React.createElement("span", { className: "dsh-image-tool-note" }, props.note));
}

/** The bundle configuration card. */
function ConfigCard() {
	const [payload, setPayload] = React.useState(null);
	const [error, setError] = React.useState(null);
	const [saved, setSaved] = React.useState(false);
	const [endpoint, setEndpoint] = React.useState("");
	const [model, setModel] = React.useState("");
	const [apiKey, setApiKey] = React.useState("");
	const [busy, setBusy] = React.useState(false);

	const load = React.useCallback(async () => {
		try {
			const next = await readConfig();
			setPayload(next);
			setEndpoint(next.baseUrl);
			setModel(next.model);
			setError(null);
		} catch (cause) {
			setError(messageOf(cause));
		}
	}, []);

	React.useEffect(() => {
		void load();
	}, [load]);

	const run = React.useCallback(async (operation) => {
		setBusy(true);
		setSaved(false);
		setError(null);
		try {
			const next = await operation();
			setPayload(next);
			setEndpoint(next.baseUrl);
			setModel(next.model);
			setApiKey("");
			setSaved(true);
		} catch (cause) {
			setError(messageOf(cause));
		} finally {
			setBusy(false);
		}
	}, []);

	if (payload === null) {
		return React.createElement("div", { className: "dsh-image-tool-settings" },
			React.createElement("span", { className: error === null ? "dsh-image-tool-note" : "dsh-image-tool-note dsh-image-tool-note-error" },
				error ?? "加载配置…"));
	}

	const disabled = busy || !payload.settingsWritable;
	const changed = endpoint.trim() !== payload.baseUrl || model.trim() !== payload.model || apiKey.trim() !== "";
	const keyConfigured = payload.apiKey.configured;

	const save = () => run(async () => {
		let next = payload;
		if (payload.settingsWritable) {
			const patch = {};
			if (endpoint.trim() !== payload.baseUrl) patch.baseUrl = endpoint;
			if (model.trim() !== payload.model) patch.model = model;
			if (Object.keys(patch).length > 0) next = await mutate("PUT", "/config", patch);
		}
		if (apiKey.trim() !== "") next = await mutate("PUT", "/key", { apiKey });
		if (next === payload) {
			setSaved(true);
			return payload;
		}
		return next;
	});

	const resetEndpoint = () => run(() => mutate("PUT", "/config", { baseUrl: null }));
	const resetModel = () => run(() => mutate("PUT", "/config", { model: null }));
	const clearKey = () => run(() => mutate("DELETE", "/key"));

	const endpointAction = payload.baseUrlSource === "config"
		? React.createElement("button", { className: "dsh-image-tool-action", type: "button", disabled, onClick: resetEndpoint }, "恢复默认")
		: null;
	const modelAction = payload.modelSource === "config"
		? React.createElement("button", { className: "dsh-image-tool-action", type: "button", disabled, onClick: resetModel }, "恢复默认")
		: null;
	const keyAction = React.createElement("button", {
		className: "dsh-image-tool-action",
		type: "button",
		disabled: busy || !keyConfigured,
		onClick: clearKey,
	}, "清除");

	const endpointNote = payload.baseUrlSource === "environment"
		? `当前来自环境变量 ${payload.baseUrlEnvironment}`
		: null;
	const modelNote = payload.modelSource === "environment"
		? `当前来自环境变量 ${payload.modelEnvironment}`
		: null;
	const keyNote = keyConfigured
		? `已保存在 ${payload.apiKey.file}`
		: `保存后写入 ${payload.apiKey.file}`;

	return React.createElement("div", { className: "dsh-image-tool-settings" },
		React.createElement(Field, {
			id: "dsh-image-tool-endpoint",
			label: "接口地址",
			value: endpoint,
			disabled,
			placeholder: payload.defaultBaseUrl,
			action: endpointAction,
			note: endpointNote,
			onChange: setEndpoint,
		}),
		React.createElement(Field, {
			id: "dsh-image-tool-model",
			label: "模型",
			value: model,
			disabled,
			placeholder: payload.defaultModel,
			action: modelAction,
			note: modelNote,
			onChange: setModel,
		}),
		React.createElement(Field, {
			id: "dsh-image-tool-key",
			label: "API key",
			value: apiKey,
			disabled: busy,
			type: "password",
			placeholder: keyConfigured ? "已配置，留空则保持不变" : "sk-...",
			action: keyAction,
			note: keyNote,
			onChange: setApiKey,
		}),
		React.createElement("div", { className: "dsh-image-tool-footer" },
			error === null ? null : React.createElement("span", { className: "dsh-image-tool-note dsh-image-tool-note-error" }, error),
			saved && error === null ? React.createElement("span", { className: "dsh-image-tool-note" }, "已保存") : null,
			React.createElement("button", {
				className: "dsh-image-tool-save",
				type: "button",
				disabled: disabled || !changed,
				onClick: save,
			}, "保存"),
		),
	);
}

/**
 * Register the card into the Plugins page's bundle-configuration slot.
 * @param ctx - browser half Context with the slot service.
 */
export function apply(ctx) {
	injectStyles();
	ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
		name: "plugins.bundle.config",
		key: "dsh-image-tool",
	}, ConfigCard));
}
