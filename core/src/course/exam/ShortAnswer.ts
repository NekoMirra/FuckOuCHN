import { SubjectType } from '../../api/Exam.js';
import TextSubjectResolver from './TextSubjectResolver.js';

/**
 * 简答题：平台一般不提供 options，答案需要以文本形式提交。
 */
class ShortAnswer extends TextSubjectResolver {
  protected type: SubjectType = 'short_answer';
  protected override label = '简答题';
}

export default ShortAnswer;
