#!/usr/bin/env node
import { Command } from 'commander';
import chalk from 'chalk';
import { DiffTester } from './core/diff-tester.js';

// Constants
const CLI_NAME = 'air';
const CLI_DESCRIPTION = '🔍 AI-driven code review tool for Git changes';
const CLI_VERSION = '1.0.3';
const DEFAULT_DIR = '.';
const DEFAULT_OUTPUT_DIR = '__report__';

interface CliOptions {
  dir: string;
  base?: string;
  output?: string;
}

function handleError(error: unknown): void {
  const message = error instanceof Error ? error.message : 'Unknown error occurred';
  console.error(chalk.red.bold('\n❌ Execution Failed:'), message);
  process.exit(1);
}

async function main(): Promise<void> {
  process.title = CLI_NAME;

  const program = new Command();

  program
    .name(CLI_NAME)
    .description(CLI_DESCRIPTION)
    .version(CLI_VERSION)
    .option('-d, --dir <path>', 'Specify the target directory', DEFAULT_DIR)
    .option('-b, --base <branch>', 'Specify the base branch to compare (if not provided, detects unpushed changes)')
    .option('-o, --output <path>', 'Specify the output directory for review reports (default: __report__)')
    .action(async (options: CliOptions) => {
      console.log(chalk.cyan.bold('\n🔍 AI Code Review Initializing...\n'));

      // Validate options
      if (!options.dir?.trim()) {
        handleError(new Error('Directory path cannot be empty'));
        return;
      }

      try {
        const outputDir = options.output?.trim() || DEFAULT_OUTPUT_DIR;
        const tester = new DiffTester(options.dir, options.base, outputDir);
        await tester.run();
      } catch (error) {
        handleError(error);
      }
    });

  program.parse();
}

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason: unknown) => {
  handleError(reason);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error: Error) => {
  handleError(error);
});

main().catch(handleError);