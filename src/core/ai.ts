import { ChatOpenAI } from '@langchain/openai';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { StructuredOutputParser } from '@langchain/core/output_parsers';
import { z } from 'zod';
import { CodeBlock } from './ast';
import { FileDiff } from './git';

// Environment variable names
const ENV_API_KEY = 'AIR_API_KEY';
const ENV_BASE_URL = 'AIR_BASE_URL';
const ENV_MODEL = 'AIR_MODEL';

// Schema definition for type safety
const ReviewOutputSchema = z.object({
  mustFix: z
    .array(
      z.object({
        location: z.string().describe('文件:行号，如 src/utils.ts:42'),
        issue: z.string().describe('问题描述'),
        code: z.string().describe('具体代码位置'),
        suggestion: z.string().describe('修复建议'),
      })
    )
    .describe('必须修复的严重问题'),
  suggestOptimize: z
    .array(
      z.object({
        location: z.string().describe('文件:行号'),
        issue: z.string().describe('问题描述'),
        direction: z.string().describe('优化方向'),
      })
    )
    .describe('建议优化的一般问题'),
  highlights: z
    .array(
      z.object({
        location: z.string().describe('文件:行号'),
        note: z.string().describe('写法亮点'),
      })
    )
    .describe('值得肯定的亮点'),
});

export interface CodeReviewResult extends z.infer<typeof ReviewOutputSchema> {}

const TEMPERATURE = 0.2;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Environment variable ${name} is required but not set. Please set it in your environment.`);
  }
  return value;
}

function getOptionalEnv(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value || fallback;
}

// System prompt template - use {{}} to escape literal braces for LangChain
const SYSTEM_PROMPT_TEMPLATE = `你是一个资深代码评审专家，专注于发现代码中容易被忽视的细节问题。请对代码变更进行深度审查。

{format_instructions}

## 规则
- 只审查本次变更的代码，不发散
- 每个问题必须精确到文件和行号
- 不确定的标注「待确认」，不要瞎猜
- 保持严谨，宁可过度审查也不要遗漏潜在问题

## 重点审查项（务必逐一检查）

### 1. 正则表达式问题（重点关注）
- 边界情况：正则是否遗漏了空字符串、特殊字符、边界匹配？
- 贪婪匹配：是否使用了贪婪量词导致匹配超出预期？考虑使用非贪婪量词
- 字符转义：特殊字符（如 . * ? + ^ $ | \\ () [] {{}}）是否正确转义？
- Unicode处理：是否正确处理Unicode字符（如中文、emoji）？
- 性能问题：是否存在回溯陷阱或复杂正则导致性能问题？
- 负向匹配：负向断言是否可能匹配到意外内容？
- 模式冗余：是否有不必要的重复模式或可简化的正则？

### 2. 边界条件检查
- 空值处理：空字符串、null、undefined、空数组、空对象是否处理？
- 极端输入：超大字符串、负数、零值、超出范围的值是否考虑？
- 并发安全：多线程/异步场景是否存在竞态条件？
- 资源清理：连接、文件句柄、内存是否正确释放？

### 3. 逻辑漏洞
- 条件遗漏：if/switch 是否遗漏了某些分支条件？
- 短路逻辑：&& || 表达式的短路特性是否正确利用？
- 循环边界：循环开始/结束条件是否正确？是否存在死循环风险？
- 异常吞没：catch块是否吞掉了重要异常信息？

### 4. 类型与安全
- 类型转换：隐式类型转换是否会导致意外行为？
- 注入风险：字符串拼接是否存在SQL/XSS/命令注入风险？
- 敏感信息：是否泄露了密码、密钥、个人信息？
- 权限检查：是否缺少必要的权限验证？

### 5. 性能隐患
- N+1问题：循环中是否存在重复查询/请求？
- 内存泄漏：事件监听器、定时器是否正确清理？
- 阻塞操作：同步阻塞是否影响性能？
- 不必要的计算：是否有可缓存或可提前终止的计算？

## 输出格式

请严格按以下格式输出审查报告：

### 🔴 必须修复（严重）
- **[文件:行号]** 问题描述 → 具体代码位置 → 修复建议

### 🟡 建议优化（一般）
- **[文件:行号]** 问题描述 → 优化方向

### 🟢 值得肯定（亮点）
- **[文件:行号]** 写法亮点`;

export class AIOrchestrator {
  private readonly llm: ChatOpenAI;
  private readonly parser: StructuredOutputParser<typeof ReviewOutputSchema>;

  constructor() {
    const apiKey = getRequiredEnv('AIR_API_KEY');
    const baseUrl = getOptionalEnv('AIR_BASE_URL', 'https://ai-gateway-oa.lexincloud.com/litellm');
    const modelName = getOptionalEnv('AIR_MODEL', 'glm-5');

    this.llm = new ChatOpenAI({
      model: modelName,
      temperature: TEMPERATURE,
      apiKey: apiKey,
      configuration: {
        baseURL: baseUrl,
      },
    });

    this.parser = StructuredOutputParser.fromZodSchema(ReviewOutputSchema);
  }

  async reviewCode(fileDiff: FileDiff, blocks: CodeBlock[]): Promise<CodeReviewResult> {
    if (!fileDiff?.filePath) {
      throw new Error('fileDiff.filePath is required');
    }
    if (!blocks || blocks.length === 0) {
      throw new Error('At least one code block is required');
    }

    const formatInstructions = this.parser.getFormatInstructions();
    const blocksStr = this.formatCodeBlocks(blocks);

    // Build prompt with format instructions injected
    const prompt = ChatPromptTemplate.fromMessages([
      ['system', SYSTEM_PROMPT_TEMPLATE],
      ['human', '文件路径: {file_path}\n文件后缀: {file_ext}\n\nGit Diff 上下文:\n```diff\n{diff_context}\n```\n\n变更的代码块:\n{code_blocks}\n\n请按照「重点审查项」逐一检查上述代码，找出所有潜在问题。'],
    ]);

    const chain = prompt.pipe(this.llm).pipe(this.parser);

    try {
      const response = await chain.invoke({
        format_instructions: formatInstructions,
        file_path: fileDiff.filePath,
        file_ext: fileDiff.ext,
        diff_context: fileDiff.diff || '',
        code_blocks: blocksStr,
      });

      return response as CodeReviewResult;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to review code: ${error.message}`);
      }
      throw error;
    }
  }

  private formatCodeBlocks(blocks: CodeBlock[]): string {
    return blocks
      .map(b => `// Function: ${b.name} (Lines ${b.startLine}-${b.endLine})\n${b.code}`)
      .join('\n\n---\n\n');
  }
}