import type { Role, WorkspaceSummary } from "@brain/contracts";
import { roleAtLeast } from "./model";

/** The parts of Knowledge and of Settings for one workspace (docs/model.md, "Where things are in the app"), each at its own address. */
const KNOWLEDGE_TABS = ["memory", "skills", "plays", "packs"] as const;
const SETTINGS_TABS = ["general", "agents", "team", "tools", "projects", "people", "health", "files"] as const;
export type KnowledgeTab = (typeof KNOWLEDGE_TABS)[number];
export type SettingsTab = (typeof SETTINGS_TABS)[number];

type Seen = Pick<WorkspaceSummary, "platform" | "role">;
const admin = (workspace: Seen): boolean => roleAtLeast(workspace.role as Role, "admin");

/** Packs are managed in the admin workspace, by its admins. */
export const knowledgeTabs = (workspace: Seen): KnowledgeTab[] => KNOWLEDGE_TABS.filter((tab) => tab !== "packs" || (workspace.platform === "admin" && admin(workspace)));
/** People, secrets and tokens are an admin's. */
export const settingsTabs = (workspace: Seen): SettingsTab[] => SETTINGS_TABS.filter((tab) => tab !== "people" || admin(workspace));
