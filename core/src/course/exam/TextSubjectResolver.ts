import { OptionId, SubjectType } from '../../api/Exam.js';
import BaseSubjectResolver, { BatchRequestItem } from './BaseSubjectResolver.js';

/**
 * 文本作答题基类：统一简答、填空、完形填空、匹配、分析等文本类题型的共享逻辑。
 */
abstract class TextSubjectResolver extends BaseSubjectResolver {
  protected abstract type: SubjectType;
  protected label = '文本题';
  protected fallbackText = '无法获取答案';

  private pass = false;
  private triedTexts = new Set<string>();
  private cached?: string;
  private englishMode = false;

  setEnglishMode(): void {
    this.englishMode = true;
  }

  protected buildPrompt(): string {
    const base = this.subject.parentDescription
      ? `${this.subject.parentDescription}\n\n问题: ${this.subject.description}`
      : this.subject.description;
    if (/_{3,}/.test(this.subject.description)) {
      return `${base}\n\n横线处需要填入英文内容。只输出填入横线的英文单词或短语（不超过 6 个词），不要解释，不要重复原题，不要加引号、编号或前缀。`;
    }
    if (this.englishMode || this.isEnglishQuestion()) {
      return `${base}\n\n请用英文作答，只给出答案本身，不要翻译成中文，不要解释。即使缺少听力原文，也必须给出一个具体答案（名词、数字或短句），禁止回答 “I don't have enough information”、“无法确定” 之类的回避内容，也禁止反问。`;
    }
    return `${base}\n\n即使缺少听力材料或原文，也必须依据题目和常识给出最可能的答案，直接作答，不要说明缺少上下文，不要拒绝回答。`;
  }

  private isEnglishQuestion(): boolean {
    const text = this.subject.description ?? '';
    return (text.match(/[A-Za-z]/g) ?? []).length >= 10;
  }

  override getBatchRequestData(): BatchRequestItem | null {
    if (this.pass) return null;

    return {
      id: this.subject.id,
      type: 'short_answer',
      description: this.buildPrompt(),
      options: [],
    };
  }

  async addAnswerFilter(score: number, ..._optionIds: OptionId[]) {
    if (score != 0) this.pass = true;
  }

  async getAnswer(): Promise<OptionId[]> {
    return [];
  }

  override async getAnswerText(): Promise<string | undefined> {
    if (this.pass) return this.cached;

    if (this._prefetchedResult?.text) {
      const t = this._prefetchedResult.text.replace(/\s+/g, ' ').trim();
      this.clearPrefetchedResult();
      if (t && !this.triedTexts.has(t)) {
        this.triedTexts.add(t);
        this.cached = t;
        return t;
      }
    }

    const prompt = this.buildPrompt();
    for (let i = 0; i < 3; i++) {
      let raw = '';
      try {
        raw = await this.aiModel.getTextResponse(prompt);
      } catch (e) {
        console.warn(
          `${this.label} AI 获取失败(第 ${i + 1}/3 次)，将使用兜底：subject=${this.subject.id} err=${String(e)}`,
        );
        break;
      }

      const t = raw.replace(/\s+/g, ' ').trim();
      if (!t || this.triedTexts.has(t)) continue;
      // 填空与英文题必须英文作答，中文解释型回答直接丢弃重试
      if (
        (/_{3,}/.test(this.subject.description) ||
          this.englishMode ||
          this.isEnglishQuestion()) &&
        /[\u4e00-\u9fff]/.test(t)
      ) {
        continue;
      }

      this.triedTexts.add(t);
      this.cached = t;
      return t;
    }

    return this.cached ?? this.fallbackText;
  }

  isPass(): boolean {
    return this.pass;
  }

  reset(): void {
    this.pass = false;
    this.triedTexts.clear();
    this.cached = undefined;
    this.clearPrefetchedResult();
  }
}

export default TextSubjectResolver;
