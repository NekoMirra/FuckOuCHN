import OpenAI from 'openai';
import 'dotenv/config';
import { exit } from 'process';
import chalk from 'chalk';
import { Agent, ProxyAgent } from 'undici';

import { input } from '../utils.js';
import { SubjectType } from '../api/Exam.js';
import Config from '../config.js';
import { format } from 'util';

type ChatCompletionCreateParams = Parameters<OpenAI['chat']['completions']['create']>[0];

const TEXT_SUBJECT_TYPES = new Set<SubjectType>([
  'short_answer',
  'fill_in_blank',
  'cloze',
  'matching',
  'analysis',
]);

function indexToLabel(index: number): string {
  // 0 -> A, 1 -> B, ... 25 -> Z, 26 -> AA ...
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`invalid index: ${index}`);
  }

  let n = index + 1;
  let s = '';
  while (n > 0) {
    n -= 1;
    s = String.fromCharCode((n % 26) + 65) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

function labelToIndex(label: string): number {
  const t = String(label ?? '')
    .trim()
    .toUpperCase();

  if (!/^[A-Z]+$/.test(t)) {
    throw new Error(`invalid label: ${label}`);
  }

  let n = 0;
  for (const ch of t) {
    n = n * 26 + (ch.charCodeAt(0) - 64); // A=1
  }
  return n - 1;
}

function extractLabels(text: string): string[] {
  // 允许："A"、"B,C"、"A C"、"答案：AC"、"选A、C" 等
  const raw = String(text ?? '')
    .replace(/答案：|答案:|答案/gi, ' ')
    .toUpperCase();

  return raw.match(/[A-Z]{1,3}/g) ?? [];
}

function parseSingleOptionIndex(raw: string, optionCount: number): number {
  const labels = extractLabels(raw);
  if (labels.length === 0) {
    throw new Error(`解析 AI 回答出错(未找到字母): ${raw}`);
  }

  let idx = labelToIndex(labels[0]);
  // 容错：如果 idx 越界且 label 是连续字母串（如 AC），尝试拆为单字母并取第一个
  if (idx >= optionCount && /^[A-Z]{2,3}$/.test(labels[0])) {
    idx = labelToIndex(labels[0][0]);
  }

  if (!Number.isInteger(idx) || idx < 0 || idx >= optionCount) {
    throw new Error(
      `AI 回答序号超出范围: label=${labels[0]} idx=${idx} options=${optionCount} raw=${raw}`,
    );
  }
  return idx;
}

function parseMultiOptionIndices(raw: string, optionCount: number): number[] {
  const tokens = extractLabels(raw);
  if (tokens.length === 0) {
    throw new Error(`解析 AI 多选回答出错(未找到字母): ${raw}`);
  }

  const indices: number[] = [];
  for (const t of tokens) {
    try {
      const i = labelToIndex(t);
      if (i >= 0 && i < optionCount) {
        indices.push(i);
      } else if (/^[A-Z]{2,3}$/.test(t)) {
        for (const ch of t) {
          const j = labelToIndex(ch);
          if (j >= 0 && j < optionCount) indices.push(j);
        }
      }
    } catch {
      // ignore invalid token
    }
  }

  const uniq = Array.from(new Set(indices)).sort((a, b) => a - b);
  if (uniq.length === 0) {
    throw new Error(`AI 多选回答全部越界/无效: raw=${raw}`);
  }
  return uniq;
}

function cleanTextAnswer(raw: string): string {
  return raw.replace(/^\s*(答案：|答案:|答案)\s*/i, '').trim();
}

/**
 * 轻量异步速率限制器：
 * 保证请求的启动间隔不高于设定 QPS，同时允许在途请求并发执行，
 * 不会像旧的 #taskQueue 那样在异常时死锁，也不会因慢请求阻塞整批吞吐。
 */
class QpsRateLimiter {
  private nextAllowedAt = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly minIntervalMs: number;

  constructor(qps: number) {
    const safeQps = Number.isFinite(qps) && qps > 0 ? qps : 1;
    this.minIntervalMs = Math.ceil(1000 / safeQps);
  }

  acquire(): Promise<void> {
    const ticket = this.chain.then(async () => {
      const now = Date.now();
      const waitMs = Math.max(0, this.nextAllowedAt - now);
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      this.nextAllowedAt = Math.max(Date.now(), this.nextAllowedAt) + this.minIntervalMs;
    });
    this.chain = ticket.catch(() => void 0);
    return ticket;
  }
}

class AIModel {
  static async init(agree: boolean = false): Promise<AIModel | null> {
    if (AIModel.instance) return AIModel.instance;

    const { api, key, model, qps } = Config.ai;

    if (!(api && key && model)) {
      console.log('不自动答题(AI未加载)');
      return null;
    }

    if (!agree) {
      console.log('你真的确定需要"AI"答题吗? ');

      if ((await input('这可能有风险需要自己承担( "y" 确定): ')) != 'y') {
        console.log('程序退出');
        exit();
      }
    }

    AIModel.instance = new AIModel(api, key, model, qps);
    return AIModel.instance;
  }

  private constructor(api: string, key: string, model: string, Qps: number) {
    const proxy = Config.proxy;
    this.#model = model;

    const timeoutMsRaw = Number(process.env._AI_TIMEOUT_MS ?? 60000);
    this.#timeoutMs =
      Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
        ? Math.max(5000, timeoutMsRaw)
        : 60000;

    const dispatcher = proxy
      ? new ProxyAgent({
        uri: `http://${proxy.host}:${proxy.port}`,
        requestTls: { rejectUnauthorized: false },
        connections: 16,
      })
      : new Agent({
        keepAliveTimeout: 30000,
        connections: 16,
      });

    this.#openai = new OpenAI({
      baseURL: api,
      apiKey: key,
      timeout: this.#timeoutMs,
      fetchOptions: {
        dispatcher,
      } as any,
    });
    this.#Qps = Number.isFinite(Qps) && Qps > 0 ? Qps : 1;
    this.#rateLimiter = new QpsRateLimiter(this.#Qps);
  }

  private async chatCreate(
    params: ChatCompletionCreateParams,
    meta?: { purpose?: string; timeoutMs?: number; attempt?: number },
  ): Promise<OpenAI.Chat.ChatCompletion> {
    await this.#rateLimiter.acquire();

    const timeoutMs = meta?.timeoutMs ?? this.#timeoutMs;
    const purpose = meta?.purpose ? ` (${meta.purpose})` : '';
    const attempt = meta?.attempt ?? 0;

    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);

    try {
      return await (this.#openai.chat.completions.create as any)(params, {
        signal: controller.signal,
      });
    } catch (e: any) {
      const name = String(e?.name ?? '');
      const code = String(e?.code ?? '');
      const msg = String(e?.message ?? e ?? '');
      const aborted =
        name === 'AbortError' ||
        code === 'ERR_CANCELED' ||
        /aborted|abort|canceled|cancelled/i.test(msg);

      if (aborted) {
        if (attempt === 0) {
          console.warn(
            `AI 请求超时，加长超时后重试：${timeoutMs}ms → ${timeoutMs * 2}ms${purpose}`,
          );
          return await this.chatCreate(params, {
            ...meta,
            timeoutMs: timeoutMs * 2,
            attempt: 1,
          });
        }
        throw new Error(`AI 请求超时：${timeoutMs}ms${purpose}`);
      }
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * 询问题目, 获取AI的回答
   */
  async getResponse(
    type: SubjectType,
    description: string,
    options: string[],
  ): Promise<number> {
    if (options.length < 2) {
      throw new Error(`问题选项数量不足 (< 2): options=${options.length}`);
    }

    let content: OpenAI.Chat.ChatCompletion;
    if (type === 'single_selection') {
      content = await this.singleSelection(description, options);
    } else if (type === 'true_or_false') {
      content = await this.trueOrFalse(description, options);
    } else {
      throw new Error(
        `AIModel.getResponse 仅支持单选/判断，当前类型=${type}；请改用 getMultiResponse / getTextResponse`,
      );
    }

    if (!content || content.choices.length === 0) {
      throw new Error('AI 没有返回任何答案 (choices 为空)');
    }

    const responses = content.choices[0].message.content?.trim() ?? '';
    return parseSingleOptionIndex(responses, options.length);
  }

  /**
   * 多选题：返回多个选项索引（去重、按升序）。
   */
  async getMultiResponse(
    type: SubjectType,
    description: string,
    options: string[],
  ): Promise<number[]> {
    if (type !== 'multiple_selection') {
      throw new Error(`getMultiResponse 仅用于 multiple_selection，当前=${type}`);
    }
    if (options.length < 2) {
      throw new Error(`问题选项数量不足 (< 2): options=${options.length}`);
    }

    const content = await this.multipleSelection(description, options);
    const raw = content?.choices?.[0]?.message?.content?.trim() ?? '';
    return parseMultiOptionIndices(raw, options.length);
  }

  /**
   * 简答题：返回答案文本。
   */
  async getTextResponse(description: string): Promise<string> {
    const content = await this.shortAnswer(description);
    const raw = content?.choices?.[0]?.message?.content?.trim() ?? '';
    if (!raw) throw new Error('AI 简答题返回为空');
    return cleanTextAnswer(raw);
  }

  async trueOrFalse(description: string, options: string[]) {
    const [questionContent, systemConstraint] = this.constraintTemplate(
      '判断题',
      description,
      options,
    );

    return await this.chatCreate(
      {
        messages: [
          { role: 'system', content: systemConstraint },
          { role: 'user', content: questionContent },
          { role: 'user', content: '请只返回正确答案的字母' },
        ],
        model: this.#model,
      },
      { purpose: 'true_or_false' },
    );
  }

  async singleSelection(description: string, options: string[]) {
    const [questionContent, systemConstraint] = this.constraintTemplate(
      '选择题',
      description,
      options,
    );

    return await this.chatCreate(
      {
        messages: [
          { role: 'system', content: systemConstraint },
          { role: 'user', content: questionContent },
          { role: 'user', content: '请只返回正确答案的字母' },
        ],
        model: this.#model,
      },
      { purpose: 'single_selection' },
    );
  }

  private constraintTemplate(
    type: string,
    description: string,
    options: string[],
  ) {
    return [
      this.questionContentTemplate(type, description, options),
      this.systemConstraintTemplate(type, options),
    ];
  }

  private questionContentTemplate(
    type: string,
    description: string,
    options: string[],
  ) {
    const isEnglish = /^[a-zA-Z0-9\s,.?!;:\-()"']+/.test(description.trim());

    if (isEnglish) {
      return format(
        '%s\n%s\n%s\n%s\n%s',
        `Please answer the following ${type === '判断题' ? 'True/False question' : type === '选择题' ? 'multiple choice question' : type}:`,
        `Question: ${description}`,
        'Options:',
        options
          .map((option, index) => `  ${indexToLabel(index)}. ${option}`)
          .join('\n'),
        '\nReturn ONLY the letter of the correct answer (e.g., A or B).',
      );
    }

    return format(
      '%s\n%s\n%s\n%s\n%s',
      `请回答以下${type}：`,
      `题目：${description}`,
      '选项：',
      options
        .map((option, index) => `  ${indexToLabel(index)}. ${option}`)
        .join('\n'),
      '\n请仔细阅读题目和选项，只返回正确答案的字母（如 A 或 B）。',
    );
  }

  private systemConstraintTemplate(type: string, options: string[]) {
    const validLabels = options.map((_, i) => indexToLabel(i)).join(', ');
    return `你是一个专业的答题助手。你将回答${type}。\n\n重要规则：\n1. 仔细理解题目要求\n2. 认真分析每个选项\n3. 只返回正确答案的字母（可选：${validLabels}）\n4. 不要返回任何解释、序号或其他内容\n5. 如果题目是英文，请用英文理解；如果是中文，请用中文理解\n\n示例输出格式：A（或 B、C 等）`;
  }

  async multipleSelection(description: string, options: string[]) {
    const [questionContent, systemConstraint] = this.constraintTemplate(
      '多选题',
      description,
      options,
    );

    return await this.chatCreate(
      {
        messages: [
          { role: 'system', content: systemConstraint },
          { role: 'user', content: questionContent },
          {
            role: 'user',
            content:
              '注意：这是多选题，可能有2个或更多正确选项。\n请仔细分析每个选项，返回所有正确答案的字母，用英文逗号分隔。\n\n输出格式示例：\n- 如果A和C正确：A,C\n- 如果B、D、E正确：B,D,E\n\n只返回字母和逗号，不要有其他内容。',
          },
        ],
        model: this.#model,
      },
      { purpose: 'multiple_selection' },
    );
  }

  async shortAnswer(description: string) {
    const isEnglish = /^[a-zA-Z0-9\s,.?!;:\-()"']+$/.test(description.trim());

    const systemConstraint = isEnglish
      ? 'You are answering a short answer question. Provide a concise, direct answer in English (1-3 sentences). Do not include explanations or formatting.'
      : '你将回答简答题。请用中文给出简洁、直接的答案（1-3句话），不要输出多余解释或格式。';

    const userPrompt = isEnglish
      ? `Question: ${description}\n\nPlease answer in English with 1-3 complete sentences. Focus on directly answering the question.`
      : `题目：${description}\n\n请用中文简洁回答，1-3句话，直接回答问题本身。`;

    return await this.chatCreate(
      {
        messages: [
          { role: 'system', content: systemConstraint },
          { role: 'user', content: userPrompt },
        ],
        model: this.#model,
      },
      { purpose: 'short_answer' },
    );
  }

  /**
   * 批量请求 AI 答案（基于滑动窗口 QPS 限流 + 并发工作池，避免慢请求卡住整批）
   */
  async batchRequest<T extends string | number>(
    requests: Array<{
      id: T;
      type: SubjectType;
      description: string;
      options: string[];
    }>,
  ): Promise<Map<T, { indices?: number[]; text?: string }>> {
    const results = new Map<T, { indices?: number[]; text?: string }>();
    if (requests.length === 0) return results;

    const qps = this.#Qps;
    // 允许适量在途并发（受 chatCreate 内部 QpsRateLimiter 严格控制发送速率）
    const workerCount = Math.min(
      requests.length,
      Math.max(2, Math.min(10, Math.ceil(qps) * 2)),
    );

    console.log(
      chalk.cyan(
        `[AI批量] 共 ${requests.length} 个请求，并发池=${workerCount}，QPS=${qps}`,
      ),
    );

    let nextIndex = 0;

    const executeOne = async (req: (typeof requests)[number]) => {
      try {
        if (TEXT_SUBJECT_TYPES.has(req.type)) {
          const content = await this.shortAnswer(req.description);
          const raw = content?.choices?.[0]?.message?.content?.trim() ?? '';
          return { text: cleanTextAnswer(raw) };
        }

        if (req.type === 'multiple_selection') {
          const content = await this.multipleSelection(req.description, req.options);
          const raw = content?.choices?.[0]?.message?.content?.trim() ?? '';
          try {
            return { indices: parseMultiOptionIndices(raw, req.options.length) };
          } catch {
            const fallback = req.options.length > 1 ? [0, 1] : [0];
            console.warn(
              chalk.yellow(`  [AI批量] 多选题 ${req.id} 解析失败，使用兜底: raw=${raw}`),
            );
            return { indices: fallback };
          }
        }

        if (req.type === 'single_selection' || req.type === 'true_or_false') {
          const content =
            req.type === 'single_selection'
              ? await this.singleSelection(req.description, req.options)
              : await this.trueOrFalse(req.description, req.options);
          const raw = content?.choices?.[0]?.message?.content?.trim() ?? '';
          try {
            return { indices: [parseSingleOptionIndex(raw, req.options.length)] };
          } catch {
            return { indices: [0] };
          }
        }

        throw new Error(`不支持的批量请求类型: ${req.type}`);
      } catch (e) {
        console.warn(chalk.yellow(`  [AI批量] 请求 ${req.id} 失败:`, String(e)));
        if (TEXT_SUBJECT_TYPES.has(req.type)) {
          return { text: '无法获取答案' };
        }
        return { indices: [0] };
      }
    };

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= requests.length) return;
          const req = requests[idx];
          const res = await executeOne(req);
          results.set(req.id, res);
        }
      }),
    );

    console.log(chalk.cyan(`[AI批量] 全部完成，共 ${results.size} 个结果`));
    return results;
  }

  get qps() {
    return this.#Qps;
  }

  #model: string;
  #openai: OpenAI;
  #Qps: number;
  #timeoutMs: number;
  #rateLimiter: QpsRateLimiter;

  static instance?: AIModel;
}

export type Num = 0 | 1 | 2 | 3;

export type Letter = 'A' | 'B' | 'C' | 'D';

export function num2Letter(n: Num): Letter {
  return String.fromCharCode(n + 'A'.charCodeAt(0)) as Letter;
}

export function letter2Num(c: Letter): Num {
  return (c.charCodeAt(0) - 'A'.charCodeAt(0)) as Num;
}

export { indexToLabel, labelToIndex, QpsRateLimiter };

export default AIModel;
