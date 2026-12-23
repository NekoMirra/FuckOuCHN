import { SubjectType } from '../../api/Exam.js';
import TextSubjectResolver from './TextSubjectResolver.js';

/**
 * 填空题/完形填空：需要用户填写文本内容
 */
class FillInBlank extends TextSubjectResolver {
  protected type: SubjectType = 'fill_in_blank';
  protected override label = '填空题';

  protected override buildPrompt(): string {
    return `${super.buildPrompt()}\n\n只输出需要填入空位的单词或短语，不要复述整句，不要输出解释。`;
  }
}

export default FillInBlank;
