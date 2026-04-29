import { execSync } from 'child_process';
import * as path from 'path';

export interface FileDiff {
  filePath: string | undefined;
  ext: string;
  diff: string;
  changedLines: number[];
}

export interface DiffMode {
  type: 'unpushed' | 'branch-compare';
  baseBranch?: string;
}

// Supported file extensions for code review
const SUPPORTED_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|java|go|rs|c|cpp|cc|cxx|h|hpp|rb|php|swift|kt|kts|scala|cs|css|scss|sass|less|html|htm|sql|sh|bash|zsh)$/;

export class GitService {
  private repoRoot: string;

  constructor(private baseDir: string) {
    if (!baseDir?.trim()) {
      throw new Error('baseDir is required');
    }
    this.repoRoot = this.getRepoRoot();
  }

  private getRepoRoot(): string {
    try {
      return execSync(`git -C "${this.baseDir}" rev-parse --show-toplevel`, {
        encoding: 'utf-8',
        stdio: 'pipe'
      }).trim();
    } catch {
      throw new Error('Failed to get git repository root. Ensure the directory is inside a git repository.');
    }
  }

  getRepoRootDir(): string {
    return this.repoRoot;
  }

  getCurrentBranch(): string {
    try {
      return execSync(`git -C "${this.baseDir}" rev-parse --abbrev-ref HEAD`, {
        encoding: 'utf-8',
        stdio: 'pipe'
      }).trim();
    } catch {
      throw new Error('Failed to get current branch name');
    }
  }

  getTrackingBranch(): string | null {
    try {
      const output = execSync(`git -C "${this.baseDir}" rev-parse --abbrev-ref --symbolic-full-name @{u}`, {
        encoding: 'utf-8',
        stdio: 'pipe'
      }).trim();
      return output || null;
    } catch {
      return null;
    }
  }

  /**
   * Check if there are unpushed commits
   */
  hasUnpushedCommits(): boolean {
    const trackingBranch = this.getTrackingBranch();
    if (!trackingBranch) {
      return false;
    }
    try {
      // Check if local branch has commits not in tracking branch
      const output = execSync(
        `git -C "${this.baseDir}" rev-list --count HEAD..${trackingBranch}`,
        { encoding: 'utf-8', stdio: 'pipe' }
      ).trim();
      return Number.parseInt(output, 10) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Get all remote names in the repository
   */
  private getRemotes(): string[] {
    try {
      const output = execSync(`git -C "${this.baseDir}" remote`, {
        encoding: 'utf-8',
        stdio: 'pipe'
      }).trim();
      return output ? output.split('\n').map(r => r.trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  /**
   * Check if a remote branch exists
   */
  private hasRemoteBranch(remote: string, branch: string): boolean {
    try {
      execSync(`git -C "${this.baseDir}" rev-parse --verify "${remote}/${branch}"`, {
        encoding: 'utf-8',
        stdio: 'pipe'
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve the best branch reference for comparison.
   * If baseBranch is a simple name like "master", try to find its remote counterpart
   * (e.g., origin/master) to compare against the original upstream state.
   */
  private resolveBaseBranchRef(baseBranch: string): string {
    // If already has remote prefix (e.g., "origin/master"), use directly
    if (baseBranch.includes('/')) {
      return baseBranch;
    }

    // Try to find remote counterpart
    const remotes = this.getRemotes();
    for (const remote of remotes) {
      if (this.hasRemoteBranch(remote, baseBranch)) {
        return `${remote}/${baseBranch}`;
      }
    }

    // Fallback to local branch if no remote found
    return baseBranch;
  }

  getDiffs(mode: DiffMode): FileDiff[] {
    try {
      const escapedBaseDir = this.escapeShellArg(this.baseDir);
      let diffOutput = '';

      if (mode.type === 'unpushed') {
        diffOutput = this.getAllUncommittedChanges(escapedBaseDir);
      } else {
        if (!mode.baseBranch?.trim()) {
          throw new Error('baseBranch is required for branch-compare mode');
        }
        // Resolve the base branch reference (prefer remote branch)
        const resolvedBranch = this.resolveBaseBranchRef(mode.baseBranch);
        const escapedBranch = this.escapeShellArg(resolvedBranch);
        const branchDiff = this.safeExec(
          `git -C "${escapedBaseDir}" diff "${escapedBranch}" --unified=3`
        );
        const workingDiff = this.safeExec(
          `git -C "${escapedBaseDir}" diff --unified=3`
        );
        diffOutput = branchDiff + workingDiff;
      }

      if (!diffOutput?.trim()) {
        return [];
      }

      return this.parseDiff(diffOutput);
    } catch (error) {
      this.handleGitError(error);
    }
  }

  /**
   * Get all uncommitted changes:
   * 1. Committed but not pushed (diff against tracking branch)
   * 2. Staged but not committed (git diff --cached)
   * 3. Working directory changes (git diff)
   */
  private getAllUncommittedChanges(escapedBaseDir: string): string {
    const trackingBranch = this.getTrackingBranch();
    let combinedDiff = '';

    // 1. Committed but not pushed changes
    if (trackingBranch) {
      const unpushedDiff = this.safeExec(
        `git -C "${escapedBaseDir}" diff "${trackingBranch}" --unified=3`
      );
      if (unpushedDiff) {
        combinedDiff += unpushedDiff;
      }
    }

    // 2. Staged changes (added but not committed)
    const stagedDiff = this.safeExec(
      `git -C "${escapedBaseDir}" diff --cached --unified=3`
    );
    if (stagedDiff) {
      combinedDiff += stagedDiff;
    }

    // 3. Working directory changes (not staged)
    const workingDiff = this.safeExec(
      `git -C "${escapedBaseDir}" diff --unified=3`
    );
    if (workingDiff) {
      combinedDiff += workingDiff;
    }

    // If no tracking branch and no diff found, try HEAD~1
    if (!combinedDiff && !trackingBranch) {
      const headDiff = this.safeExec(
        `git -C "${escapedBaseDir}" diff HEAD~1 --unified=3`
      );
      if (headDiff) {
        combinedDiff = headDiff;
      }
    }

    return combinedDiff;
  }

  private safeExec(command: string): string {
    try {
      return execSync(command, { encoding: 'utf-8', stdio: 'pipe' });
    } catch {
      return '';
    }
  }

  private escapeShellArg(arg: string): string {
    return arg.replace(/"/g, '\\"').replace(/\$/g, '\\$');
  }

  private handleGitError(error: unknown): never {
    if (error instanceof Error) {
      throw new Error(`Git diff failed: ${error.message}`);
    }
    throw new Error('Unknown git error occurred');
  }

  private parseDiff(diffOutput: string): FileDiff[] {
    const files: FileDiff[] = [];
    const fileBlocks = diffOutput.split(/^diff --git /m).slice(1);

    for (const block of fileBlocks) {
      const lines = block.split('\n');
      const filePathMatch = lines[0]?.match(/\sb\/(\S+)/);
      if (!filePathMatch) continue;

      const rawPath = filePathMatch[1];
      if (!rawPath || !SUPPORTED_EXTENSIONS.test(rawPath)) continue;

      const ext = path.extname(rawPath);
      const changedLines: number[] = [];
      let currentLine = 0;

      for (const line of lines) {
        const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
        if (hunkMatch) {
          const lineNum = hunkMatch[1];
          if (lineNum) {
            currentLine = Number.parseInt(lineNum, 10);
          }
          continue;
        }

        if (line.startsWith('+') && !line.startsWith('+++')) {
          changedLines.push(currentLine);
        }

        if (!line.startsWith('-') && !line.startsWith('\\')) {
          currentLine++;
        }
      }

      if (changedLines.length > 0) {
        files.push({
          filePath: rawPath,
          ext,
          diff: `diff --git ${block}`,
          changedLines,
        });
      }
    }

    return files;
  }
}