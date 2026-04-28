import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { GitService, DiffMode, FileDiff } from './git.js';
import { AstExtractor } from './ast.js';
import { AIOrchestrator, CodeReviewResult } from './ai.js';

// Configuration constants
const REPORT_FILE_NAME = 'code-review-report.md';
const MAX_CONCURRENCY = 5;

interface IndexEntry {
  file: string;
  reportFileName: string;
  mustFixCount: number;
  suggestCount: number;
  highlightCount: number;
}

/**
 * Run tasks with limited concurrency using a proper queue pattern
 */
async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  processor: (item: T) => Promise<R | null>
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;

  async function worker(): Promise<void> {
    while (index < items.length) {
      const currentIndex = index++;
      const item = items[currentIndex]!;
      const result = await processor(item);
      if (result !== null) {
        results.push(result);
      }
    }
  }

  // Create worker pool
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);

  return results;
}

export class DiffTester {
  private readonly git: GitService;
  private readonly ast: AstExtractor;
  private readonly ai: AIOrchestrator;
  private readonly outputDir: string;
  private readonly baseDir: string;
  private readonly diffMode: DiffMode;
  private readonly timestamp: string;

  constructor(dir: string, baseBranch?: string, outputDir?: string) {
    if (!dir?.trim()) {
      throw new Error('Directory path is required');
    }

    this.baseDir = path.resolve(dir);
    this.git = new GitService(dir);
    this.ast = new AstExtractor();
    this.ai = new AIOrchestrator();
    this.timestamp = new Date().toISOString();

    // Determine diff mode based on whether baseBranch is provided
    this.diffMode = baseBranch?.trim()
      ? { type: 'branch-compare', baseBranch }
      : { type: 'unpushed' };

    // Resolve output directory
    // If outputDir is absolute, use it directly; otherwise resolve relative to baseDir
    this.outputDir = outputDir && path.isAbsolute(outputDir)
      ? outputDir
      : path.join(this.baseDir, outputDir || '__report__');
  }

  async run(): Promise<void> {
    console.log(chalk.gray(`📂 Target Directory: ${this.baseDir}`));
    console.log(chalk.gray(`📁 Git Repository Root: ${this.git.getRepoRootDir()}`));
    console.log(chalk.gray(`📝 Output Directory: ${this.outputDir}\n`));

    // Display comparison info based on mode
    this.printModeInfo();

    const diffs = this.git.getDiffs(this.diffMode);
    if (diffs.length === 0) {
      console.log(chalk.green('✨ No code changes detected. Have a good day!'));
      return;
    }

    console.log(chalk.yellow(`Found ${diffs.length} modified file(s) to review (max ${MAX_CONCURRENCY} concurrent).\n`));

    this.ensureOutputDir();

    // Process files concurrently
    const reviewTasks = await runWithConcurrency(diffs, MAX_CONCURRENCY, (diff) =>
      this.processFile(diff)
    );

    if (reviewTasks.length === 0) {
      console.log(chalk.yellow('\n⚠️ No review results generated.'));
      this.cleanupEmptyDir();
      return;
    }

    // Generate summary report after all file reports are done
    this.generateSummaryReport(reviewTasks);

    console.log(chalk.green(`\n✅ Summary report saved to: ${path.join(this.outputDir, REPORT_FILE_NAME)}`));
    console.log(chalk.green(`✅ ${reviewTasks.length} file report(s) generated.`));
  }

  private printModeInfo(): void {
    if (this.diffMode.type === 'unpushed') {
      const currentBranch = this.git.getCurrentBranch();
      const trackingBranch = this.git.getTrackingBranch();
      console.log(chalk.gray(`🔀 Mode: Unpushed changes on '${currentBranch}'`));
      if (trackingBranch) {
        console.log(chalk.gray(`   Comparing with: ${trackingBranch}\n`));
      } else {
        console.log(chalk.gray(`   Comparing with: HEAD~1 (no tracking branch)\n`));
      }
    } else {
      console.log(chalk.gray(`🔀 Mode: Branch comparison`));
      console.log(chalk.gray(`   Comparing with: ${this.diffMode.baseBranch}\n`));
    }
  }

  private async processFile(diff: FileDiff): Promise<IndexEntry | null> {
    const filePath = diff.filePath || 'unknown';
    console.log(chalk.cyan(`⏳ Reviewing: ${filePath}`));

    try {
      const blocks = this.ast.extractRelevantBlocks(this.git.getRepoRootDir(), diff);
      if (blocks.length === 0) {
        console.log(chalk.gray(`   ⤷ [${filePath}] Skipped (No relevant code blocks changed)`));
        return null;
      }

      const reviewResult = await this.ai.reviewCode(diff, blocks);
      if (
        !reviewResult.mustFix?.length &&
        !reviewResult.suggestOptimize?.length &&
        !reviewResult.highlights?.length
      ) {
        console.log(chalk.gray(`   ⤷ [${filePath}] Skipped (No issues found)`));
        return null;
      }

      // Generate individual file report immediately
      const reportFileName = this.generateFileReport(filePath, reviewResult);

      // Print inline summary
      this.printReviewSummary(filePath, reviewResult);

      const mustFixCount = reviewResult.mustFix?.length || 0;
      const suggestCount = reviewResult.suggestOptimize?.length || 0;
      const highlightCount = reviewResult.highlights?.length || 0;

      return {
        file: filePath,
        reportFileName,
        mustFixCount,
        suggestCount,
        highlightCount,
      };
    } catch (error) {
      this.handleError(filePath, error);
      return null;
    }
  }

  private generateFileReport(filePath: string, review: CodeReviewResult): string {
    const reportFileName = this.getReportFileName(filePath);
    const reportFilePath = path.join(this.outputDir, reportFileName);

    let content = `# Code Review: ${filePath}\n\n`;
    content += `**Generated:** ${this.timestamp}\n\n`;
    content += `---\n\n`;

    // Must Fix section
    if (review.mustFix?.length > 0) {
      content += `## 🔴 必须修复（严重）\n\n`;
      for (const issue of review.mustFix) {
        content += `- **[${issue.location}]** ${issue.issue} → ${issue.code} → ${issue.suggestion}\n`;
      }
      content += `\n`;
    }

    // Suggest Optimize section
    if (review.suggestOptimize?.length > 0) {
      content += `## 🟡 建议优化（一般）\n\n`;
      for (const suggestion of review.suggestOptimize) {
        content += `- **[${suggestion.location}]** ${suggestion.issue} → ${suggestion.direction}\n`;
      }
      content += `\n`;
    }

    // Highlights section
    if (review.highlights?.length > 0) {
      content += `## 🟢 值得肯定（亮点）\n\n`;
      for (const highlight of review.highlights) {
        content += `- **[${highlight.location}]** ${highlight.note}\n`;
      }
      content += `\n`;
    }

    fs.writeFileSync(reportFilePath, content, 'utf-8');
    return reportFileName;
  }

  private printReviewSummary(filePath: string, result: CodeReviewResult): void {
    const mustFixCount = result.mustFix?.length || 0;
    const suggestCount = result.suggestOptimize?.length || 0;
    const highlightCount = result.highlights?.length || 0;

    const icon = this.getStatusIcon(mustFixCount, suggestCount);
    console.log(chalk.green(`   ⤷ [${filePath}] ${icon} Completed: ${mustFixCount} fix | ${suggestCount} suggest | ${highlightCount} highlight`));
  }

  private handleError(filePath: string, error: unknown): void {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.log(chalk.red(`   ⤷ [${filePath}] Error: ${message}`));
  }

  private getStatusIcon(mustFixCount: number, suggestCount: number): string {
    if (mustFixCount > 0) return '🔴';
    if (suggestCount > 0) return '🟡';
    return '🟢';
  }

  private generateSummaryReport(entries: IndexEntry[]): void {
    const summaryPath = path.join(this.outputDir, REPORT_FILE_NAME);

    let content = `# AI Code Review Report\n\n`;
    content += `**Generated:** ${this.timestamp}\n`;
    content += `**Base Directory:** ${this.baseDir}\n`;
    content += `**Git Root:** ${this.git.getRepoRootDir()}\n`;

    if (this.diffMode.type === 'unpushed') {
      content += `**Mode:** Unpushed changes on '${this.git.getCurrentBranch()}'\n`;
      const tracking = this.git.getTrackingBranch();
      content += `**Comparing with:** ${tracking || 'HEAD~1'}\n`;
    } else {
      content += `**Mode:** Branch comparison\n`;
      content += `**Comparing with:** ${this.diffMode.baseBranch}\n`;
    }

    // Summary statistics
    const totalMustFix = entries.reduce((sum, e) => sum + e.mustFixCount, 0);
    const totalSuggest = entries.reduce((sum, e) => sum + e.suggestCount, 0);
    const totalHighlights = entries.reduce((sum, e) => sum + e.highlightCount, 0);
    const filesWithIssues = entries.filter((e) => e.mustFixCount > 0).length;

    content += `\n---\n\n## Summary\n\n`;
    content += `- **Files Reviewed:** ${entries.length}\n`;
    content += `- **🔴 Must Fix:** ${totalMustFix}\n`;
    content += `- **🟡 Suggest Optimize:** ${totalSuggest}\n`;
    content += `- **🟢 Highlights:** ${totalHighlights}\n`;
    content += `- **Files with Issues:** ${filesWithIssues}\n`;

    // Index table
    content += `\n---\n\n## File Index\n\n`;
    content += `| Status | File | 🔴 Must Fix | 🟡 Suggest | 🟢 Highlights |\n`;
    content += `|:------:|:-----|:-----------:|:----------:|:-------------:|\n`;

    for (const entry of entries) {
      const statusIcon = this.getStatusIcon(entry.mustFixCount, entry.suggestCount);
      content += `| ${statusIcon} | [${entry.file}](./${entry.reportFileName}) | ${entry.mustFixCount} | ${entry.suggestCount} | ${entry.highlightCount} |\n`;
    }

    fs.writeFileSync(summaryPath, content, 'utf-8');
  }

  private ensureOutputDir(): void {
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
  }

  private cleanupEmptyDir(): void {
    if (fs.existsSync(this.outputDir) && fs.readdirSync(this.outputDir).length === 0) {
      fs.rmSync(this.outputDir, { recursive: true, force: true });
    }
  }

  private getReportFileName(filePath: string): string {
    // Convert file path to report file name
    // e.g., "src/utils/helper.ts" → "src-utils-helper.ts.md"
    const normalized = filePath.replaceAll('/', '-').replaceAll('\\', '-');
    return `${normalized}.md`;
  }
}