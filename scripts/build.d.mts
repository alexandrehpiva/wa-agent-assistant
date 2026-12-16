// Types of `build.mjs` for the tests (the script is plain JavaScript: it runs before any build exists).
export function workDirNames(outDir: string): { staging: string; old: string };
export function swapBuild(options: { outDir: string; compile: (dir: string) => void; pid?: number }): {
  outDir: string;
};
export function copyTtsWorker(dir: string, srcRoot?: string): string[];
export function buildContracts(options?: {
  outDir?: string;
  swap?: (options: { outDir: string; compile: (dir: string) => void }) => { outDir: string };
}): { outDir: string };
export function copyJudgeRubric(dir: string, srcRoot?: string): string;
export function copyContracts(dir: string, srcRoot?: string): string;
