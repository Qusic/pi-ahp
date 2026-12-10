export const SLASH_TRIGGER = "/";

export interface SlashCommand {
	readonly name: string;
	readonly description?: string;
}
