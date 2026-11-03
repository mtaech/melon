/**
 * The API key's storage: a single file outside the profile configuration, read
 * once per tool call. The settings page rewrites it, so a rotated key applies
 * on the next call without restarting dsh and without a literal ever entering
 * a profile patch.
 */
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ImageToolConfig } from "./config.js";

/**
 * Read the trimmed key from a file.
 * @param path - absolute key-file path.
 * @returns the key, or an empty string when the file is missing or blank.
 */
export async function readKeyFile(path: string): Promise<string> {
	if (path === "") return "";
	try {
		return (await readFile(path, "utf8")).trim();
	} catch {
		return "";
	}
}

/**
 * Resolve the API key for one call: literal config, then the key file (which
 * the settings card rewrites), then the launch environment.
 * @param settings - resolved plugin configuration.
 * @returns the trimmed key, or an empty string when none is configured.
 */
export async function resolveApiKey(settings: ImageToolConfig): Promise<string> {
	if (settings.apiKey !== "") return settings.apiKey;
	const file = await readKeyFile(settings.apiKeyFile);
	if (file !== "") return file;
	return settings.apiKeyEnvironment ?? "";
}

/** Whether the key file exists and holds a non-blank key. */
export async function keyFileConfigured(path: string): Promise<boolean> {
	return (await readKeyFile(path)) !== "";
}

/**
 * Persist the key for future calls.
 * @param path - absolute key-file path.
 * @param key - the new key; trimmed before writing.
 * @throws Error when the key is blank.
 */
export async function writeKeyFile(path: string, key: string): Promise<void> {
	const trimmed = key.trim();
	if (trimmed === "") throw new Error("API key 不能为空");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, trimmed, { encoding: "utf8", mode: 0o600 });
	// `mode` only applies to a newly created file; an existing file keeps its bits.
	await chmod(path, 0o600);
}

/**
 * Remove the stored key.
 * @returns whether a file was there.
 */
export async function deleteKeyFile(path: string): Promise<boolean> {
	if (path === "") return false;
	const present = await keyFileConfigured(path);
	await rm(path, { force: true });
	return present;
}
