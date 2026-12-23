import { format } from 'util';
import { OptionId, SubjectType } from '../../api/Exam.js';
import BaseSubjectResolver, { BatchRequestItem, Option } from './BaseSubjectResolver.js';

class SingleSelection extends BaseSubjectResolver {
  protected type: SubjectType = 'single_selection';
  private wrongOptionIds = new Set<OptionId>();

  async addAnswerFilter(_: number, ...optionIds: OptionId[]) {
    const validIds = new Set(this.subject.options.map((o) => o.id));
    for (const optId of optionIds) {
      if (!validIds.has(optId)) {
        throw new Error(format("Oops! don't have:", optId, 'Option'));
      }
      this.wrongOptionIds.add(optId);
    }
  }

  private getRemainingOptions(): Option[] {
    return this.subject.options.filter((opt) => !this.wrongOptionIds.has(opt.id));
  }

  private getFullDescription(): string {
    return this.subject.parentDescription
      ? `${this.subject.parentDescription}\n\n问题: ${this.subject.description}`
      : this.subject.description;
  }

  override getBatchRequestData(): BatchRequestItem | null {
    if (this.isPass()) return null;

    const opts = this.getRemainingOptions();
    return {
      id: this.subject.id,
      type: this.type,
      description: this.getFullDescription(),
      options: opts.map((o) => o.content),
    };
  }

  async getAnswer(): Promise<OptionId[]> {
    const { options } = this.subject;

    if (this.wrongOptionIds.size >= options.length) {
      throw new Error('impossable: all options is wrong!!');
    }

    const opts = this.getRemainingOptions();

    // only leave one option
    if (opts.length === 1) {
      return [opts[0].id];
    }

    // 优先使用预获取的结果
    if (this._prefetchedResult?.indices?.length) {
      const idx = this._prefetchedResult.indices[0];
      this.clearPrefetchedResult();
      if (idx >= 0 && idx < opts.length) {
        return [opts[idx].id];
      }
    }

    const answer = await this.aiModel
      .getResponse(
        this.type,
        this.getFullDescription(),
        opts.map(({ content }) => content),
      )
      .catch((e) => {
        console.warn(
          `单选/判断题 AI 获取失败，使用兜底选项(第一个)：subject=${this.subject.id} type=${this.type} err=${String(e)}`,
        );
        return 0;
      });

    const idx =
      Number.isInteger(answer) && answer >= 0 && answer < opts.length ? answer : 0;
    return [opts[idx].id];
  }

  isPass(): boolean {
    return this.subject.options.length - this.wrongOptionIds.size === 1;
  }

  reset(): void {
    this.wrongOptionIds.clear();
    this.clearPrefetchedResult();
  }
}

export default SingleSelection;
