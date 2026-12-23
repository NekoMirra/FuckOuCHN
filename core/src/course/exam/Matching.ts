import { SubjectType } from '../../api/Exam.js';
import TextSubjectResolver from './TextSubjectResolver.js';

/**
 * 匹配题：将左边项目与右边项目配对
 */
class Matching extends TextSubjectResolver {
  protected type: SubjectType = 'matching';
  protected override label = '匹配题';
  protected override fallbackText = '无法获取匹配答案';

  protected override buildPrompt(): string {
    const optionsDesc = this.subject.options
      .map((o, i) => `${i + 1}. ${o.content}`)
      .join('\n');
    return `${this.subject.description}\n\n可选项：\n${optionsDesc}\n\n请根据题目要求，给出正确的匹配关系。`;
  }
}

export default Matching;
