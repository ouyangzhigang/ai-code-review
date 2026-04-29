import * as parser from '@babel/parser';
import traverse from '@babel/traverse';
import * as fs from 'fs';
import * as path from 'path';
import { FileDiff } from './git';

export interface CodeBlock {
  name: string;
  code: string;
  startLine: number;
  endLine: number;
}

const LINE_TOLERANCE = 1;
const CONTEXT_LINES = 5; // Lines before and after changed line for non-JS languages

// Extensions that can be parsed with Babel (JavaScript/TypeScript family)
const BABEL_SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'];

export class AstExtractor {
  extractRelevantBlocks(repoRoot: string, fileDiff: FileDiff): CodeBlock[] {
    // Input validation
    if (!repoRoot?.trim()) {
      throw new Error('repoRoot is required');
    }
    if (!fileDiff?.filePath) {
      throw new Error('fileDiff.filePath is required');
    }
    if (!fileDiff.changedLines || fileDiff.changedLines.length === 0) {
      return [];
    }

    const fullPath = path.join(repoRoot, fileDiff.filePath);
    const ext = fileDiff.ext;

    let code: string;
    try {
      code = fs.readFileSync(fullPath, 'utf-8');
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to read file ${fullPath}: ${error.message}`);
      }
      throw error;
    }

    // Use different extraction strategies based on file type
    if (BABEL_SUPPORTED_EXTENSIONS.includes(ext)) {
      return this.extractWithBabel(code, fileDiff, ext);
    } else {
      return this.extractWithContext(code, fileDiff.changedLines);
    }
  }

  /**
   * Extract code blocks using Babel AST parser (for JS/TS family)
   */
  private extractWithBabel(code: string, fileDiff: FileDiff, ext: string): CodeBlock[] {
    let scriptStartLine = 0;
    let parsedCode = code;

    // For Vue files, extract script section
    if (ext === '.vue') {
      const extracted = this.extractVueScript(code);
      if (!extracted.script) {
        return [];
      }
      parsedCode = extracted.script;
      scriptStartLine = extracted.startLine;
    }

    // For Svelte files, extract script section
    if (ext === '.svelte') {
      const extracted = this.extractSvelteScript(code);
      if (!extracted.script) {
        return [];
      }
      parsedCode = extracted.script;
      scriptStartLine = extracted.startLine;
    }

    let ast: ReturnType<typeof parser.parse>;
    try {
      ast = parser.parse(parsedCode, {
        sourceType: 'module',
        plugins: ['typescript', 'jsx', 'decorators-legacy'],
      });
    } catch (error) {
      // If AST parsing fails, fallback to context-based extraction
      if (error instanceof Error) {
        console.warn(`AST parse failed for ${fileDiff.filePath}, using context-based extraction: ${error.message}`);
      }
      return this.extractWithContext(code, fileDiff.changedLines);
    }

    const blocks: CodeBlock[] = [];
    const codeLines = parsedCode.split('\n');

    // Adjust changed lines for Vue/Svelte files
    const adjustedChangedLines = scriptStartLine > 0
      ? fileDiff.changedLines.map(line => line - scriptStartLine + 1).filter(line => line > 0)
      : fileDiff.changedLines;

    traverse(ast, {
      FunctionDeclaration: (nodePath) => {
        this.handleFunction(nodePath, codeLines, adjustedChangedLines, blocks);
      },
      ClassMethod: (nodePath) => {
        this.handleFunction(nodePath, codeLines, adjustedChangedLines, blocks);
      },
      ObjectMethod: (nodePath) => {
        // Handle Vue Options API methods: data(), created(), computed properties, etc.
        this.handleFunction(nodePath, codeLines, adjustedChangedLines, blocks);
      },
      ArrowFunctionExpression: (nodePath) => {
        if (nodePath.parent.type === 'VariableDeclarator') {
          const parentNode = nodePath.parent as { loc?: { start: { line: number }; end: { line: number } } };
          this.handleFunction(nodePath, codeLines, adjustedChangedLines, blocks, parentNode.loc);
        }
      },
    });

    // Restore original line numbers for Vue/Svelte files
    if (scriptStartLine > 0 && blocks.length > 0) {
      blocks.forEach(block => {
        block.startLine += scriptStartLine - 1;
        block.endLine += scriptStartLine - 1;
      });
    }

    return blocks;
  }

  /**
   * Extract code blocks based on line context (for non-JS languages)
   * This approach extracts code around changed lines with context
   */
  private extractWithContext(code: string, changedLines: number[]): CodeBlock[] {
    const codeLines = code.split('\n');
    const blocks: CodeBlock[] = [];
    const processedRanges: Set<string> = new Set();

    for (const changedLine of changedLines) {
      // Calculate context range
      const startLine = Math.max(1, changedLine - CONTEXT_LINES);
      const endLine = Math.min(codeLines.length, changedLine + CONTEXT_LINES);

      // Create a unique key for this range to avoid duplicates
      const rangeKey = `${startLine}-${endLine}`;
      if (processedRanges.has(rangeKey)) {
        continue;
      }
      processedRanges.add(rangeKey);

      // Try to identify block name from the code
      const blockName = this.identifyBlockName(codeLines.slice(startLine - 1, endLine).join('\n'), startLine);

      blocks.push({
        name: blockName,
        code: '', // Will be filled after merging
        startLine,
        endLine,
      });
    }

    // Merge overlapping blocks first
    const mergedBlocks = this.mergeOverlappingBlocks(blocks);

    // Now fill in the code content for merged blocks
    for (const block of mergedBlocks) {
      block.code = codeLines.slice(block.startLine - 1, block.endLine).join('\n');
    }

    return mergedBlocks;
  }

  /**
   * Try to identify function/class name from code content
   */
  private identifyBlockName(code: string, startLine: number): string {
    // Common patterns for different languages
    const patterns = [
      // Python
      /^def\s+(\w+)\s*\(/,
      /^class\s+(\w+)/,
      /^async\s+def\s+(\w+)\s*\(/,
      // Java/C/C++/Go/Rust
      /^public\s+.*?\s+(\w+)\s*\(/,
      /^private\s+.*?\s+(\w+)\s*\(/,
      /^protected\s+.*?\s+(\w+)\s*\(/,
      /^static\s+.*?\s+(\w+)\s*\(/,
      /^fn\s+(\w+)\s*\(/,
      /^func\s+(\w+)\s*\(/,
      /^def\s+(\w+)\s*\(/,
      /^void\s+(\w+)\s*\(/,
      /^int\s+(\w+)\s*\(/,
      /^string\s+(\w+)\s*\(/,
      /^bool\s+(\w+)\s*\(/,
      /^class\s+(\w+)/,
      /^struct\s+(\w+)/,
      /^interface\s+(\w+)/,
      // Ruby
      /^def\s+(\w+)/,
      /^class\s+(\w+)/,
      /^module\s+(\w+)/,
      // PHP
      /^function\s+(\w+)\s*\(/,
      /^class\s+(\w+)/,
      // Swift/Kotlin
      /^func\s+(\w+)\s*\(/,
      /^class\s+(\w+)/,
      // Scala
      /^def\s+(\w+)/,
      /^class\s+(\w+)/,
      /^object\s+(\w+)/,
      // Shell
      /^function\s+(\w+)/,
      /^(\w+)\s*\(\)\s*\{/,
    ];

    const lines = code.split('\n');
    for (const line of lines) {
      for (const pattern of patterns) {
        const match = line.match(pattern);
        if (match && match[1]) {
          return match[1];
        }
      }
    }

    return `code_block_${startLine}`;
  }

  /**
   * Merge overlapping or adjacent blocks to reduce redundancy
   * Returns blocks with updated startLine/endLine (code will be filled later)
   */
  private mergeOverlappingBlocks(blocks: CodeBlock[]): CodeBlock[] {
    if (blocks.length === 0) return blocks;

    // Sort by start line
    const sorted = [...blocks].sort((a, b) => a.startLine - b.startLine);
    const merged: CodeBlock[] = [];

    let current = sorted[0]!;

    for (let i = 1; i < sorted.length; i++) {
      const next = sorted[i]!;

      // Check if blocks overlap or are adjacent
      if (next.startLine <= current.endLine + 1) {
        // Merge blocks - extend current block to cover the next one
        // Keep the name from the first block that has a meaningful name
        const currentName = current.name.startsWith('code_block_') ? next.name : current.name;
        current = {
          name: currentName,
          code: '', // Will be filled after merging completes
          startLine: current.startLine,
          endLine: Math.max(current.endLine, next.endLine),
        };
      } else {
        merged.push(current);
        current = next;
      }
    }

    merged.push(current);
    return merged;
  }

  private extractVueScript(vueContent: string): { script: string; startLine: number } {
    // Match all <script> tags to get the main script content
    // This handles cases where there might be multiple script tags (e.g., setup script)
    const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
    const matches = [...vueContent.matchAll(scriptRegex)];

    if (matches.length === 0) {
      return { script: '', startLine: 0 };
    }

    // Use the last match (usually the main script block)
    const match = matches.at(-1);
    if (!match || !match[0]) {
      return { script: '', startLine: 0 };
    }

    // Calculate the exact line where script content starts
    // Find the position of the closing > of <script> tag
    const fullMatch = match[0];
    const scriptTagEnd = fullMatch.indexOf('>') + 1;
    const beforeContentInTag = fullMatch.substring(0, scriptTagEnd);

    // Get the position of this match in the original content
    const matchIndex = vueContent.lastIndexOf(fullMatch);
    const beforeScript = vueContent.substring(0, matchIndex);
    const baseLineCount = beforeScript.split('\n').length;

    // Count lines within the script tag before content
    const linesInTagPrefix = beforeContentInTag.split('\n').length - 1;

    // Script content starts at baseLineCount + linesInTagPrefix
    const startLine = baseLineCount + linesInTagPrefix;

    // Get script content (preserve original formatting, no trim)
    const scriptContent = match[1] ?? '';

    return { script: scriptContent, startLine };
  }

  private extractSvelteScript(svelteContent: string): { script: string; startLine: number } {
    // Match all <script> tags for Svelte components
    const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
    const matches = [...svelteContent.matchAll(scriptRegex)];

    if (matches.length === 0) {
      return { script: '', startLine: 0 };
    }

    const match = matches.at(-1);
    if (!match) {
      return { script: '', startLine: 0 };
    }

    const matchIndex = svelteContent.lastIndexOf(match[0]);
    const beforeScript = svelteContent.substring(0, matchIndex);
    const startLine = beforeScript.split('\n').length;
    const scriptContent = match[1]?.trim() ?? '';

    return { script: scriptContent, startLine: startLine + 1 };
  }

  private handleFunction(
    nodePath: any,
    codeLines: string[],
    changedLines: number[],
    blocks: CodeBlock[],
    overrideLoc?: { start: { line: number }; end: { line: number } } | null
  ): void {
    const loc = overrideLoc ?? nodePath.node.loc;
    if (!loc) return;

    const blockStart = loc.start.line;
    const blockEnd = loc.end.line;

    const isAffected = changedLines.some(
      (line: number) => line >= blockStart - LINE_TOLERANCE && line <= blockEnd + LINE_TOLERANCE
    );

    if (isAffected) {
      const name = nodePath.node.key?.name ?? nodePath.node.id?.name ?? 'anonymous_function';
      const blockCode = codeLines.slice(blockStart - 1, blockEnd).join('\n');

      blocks.push({
        name,
        code: blockCode,
        startLine: blockStart,
        endLine: blockEnd,
      });
    }
  }
}