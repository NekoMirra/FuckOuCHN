import type { CourseType } from '../processor.js';
import OnlineVideoProc from './OnlineVideoProc.js';

/**
 * 教室录播处理器：复用音视频播放器与进度上报逻辑。
 */
export default class LessonReplayProc extends OnlineVideoProc {
  override name: CourseType = 'lesson_replay';
}
