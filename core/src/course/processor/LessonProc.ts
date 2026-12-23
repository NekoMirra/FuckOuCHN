import type { CourseType } from '../processor.js';
import OnlineVideoProc from './OnlineVideoProc.js';

/**
 * 录播教材处理器：复用音视频播放器与进度上报逻辑。
 */
export default class LessonProc extends OnlineVideoProc {
  override name: CourseType = 'lesson';
}
