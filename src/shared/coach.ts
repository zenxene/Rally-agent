import type { ActiveSelection } from "./models.ts";

/** Settings shared by background memory/idea work and quiet Router handoff. */
export interface CoachSettings {
	enabled: boolean;
	autoHandoff: boolean;
	/** Optional for handoff (falls back to the main model); required for memory/ideas. */
	model: ActiveSelection | null;
	/** Local HH:mm. Memory upkeep starts at quietStart; no daytime ideas inside the window. */
	quietStart: string;
	quietEnd: string;
	ideasPerDay: 0 | 1 | 2;
}

export const DEFAULT_COACH: CoachSettings = { enabled: false, autoHandoff: true, model: null, quietStart: "02:00", quietEnd: "08:00", ideasPerDay: 1 };
