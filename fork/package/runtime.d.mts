export function initializeFork(): string;
export function forkActive(): boolean;
export function cliName(): "bfwht" | "t3";
export function cliInteractive(): boolean;
export function formatCliVersion(version: string, color: boolean): string;
export function assertForkBaseDir(baseDir: string): void;
export function forkElectronData(): string | null;
