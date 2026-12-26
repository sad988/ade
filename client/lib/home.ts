/** The Paseo project with this name belongs to ADE itself. Its workspace shows the jobs of every project. */
export const HOME_PROJECT = "ADE";

/** The ADE tab of a workspace. */
export const PANEL_ID = "ade-workspace";

/** For workspaces: is this the one of ADE itself? The title does not count, because Paseo renames workspaces. */
export const isHome = ({ projectDisplayName }: { projectDisplayName: string }): boolean => projectDisplayName === HOME_PROJECT;

/** For projects: can jobs be done in it? The one of ADE has no code. */
export const takesJobs = ({ displayName }: { displayName: string }): boolean => displayName !== HOME_PROJECT;

/** Params that lead the ADE screen on to its workspace. Each request is new, so that it is carried out once. */
export const homeParams = (now = Date.now()): { home: string } => ({ home: String(now) });
