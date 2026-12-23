import { AxiosError, HttpStatusCode } from 'axios';
import chalk from 'chalk';
import type { Page } from 'playwright';

import type { Processor } from '../processor.js';

import AIModel, { indexToLabel } from '../../ai/AIModel.js';
import course from '../../api/course.js';
import Exam, { OptionId, SubjectId } from '../../api/Exam.js';
import { sleep, stripHtmlToText } from '../../utils.js';
import BaseSubjectResolver, { BatchRequestItem } from '../exam/BaseSubjectResolver.js';
import { createResolver, hasResolver, s2s } from '../exam/resolver.js';
import type { CourseInfo, CourseType } from '../search.js';
import { markSkipped } from '../skipCache.js';
import Config from '../../config.js';

/**
 * score当你全部答对就是100, point是得分百分比, 比如总分112, 实际你exam_score最大为: 100
 */
export default class ExamProc implements Processor {
  name: CourseType = 'exam';
  // 考试处理器完全通过后端 API 完成，不需要驱动浏览器跳转和等待 SPA 加载
  requiresPage = false;

  #courseInfo?: CourseInfo;
  #totalPoints: number = Config.totalPoints;
  #totalScore: number = -1;
  #announceStatus?: string;
  #submittedOnce = false;

  private maxRetries = Config.examMaxRetries;

  async condition(info: CourseInfo) {
    this.#courseInfo = info;
    console.log('id:', info.activityId);
    const exam = new Exam(info.activityId);

    if (!AIModel.instance) {
      console.log('AI 未加载: skip');
      return false;
    }

    const support = await this.checkExamRunnable(exam);
    if (!support.ok) {
      console.log(`${support.reason}: skip`);
      // 站点把提交次数为 0 的练习卷长期留在未完成列表，重启后无需再试
      if (support.reason.includes('不允许提交')) {
        markSkipped(info.activityId, support.reason);
      }
      return false;
    }

    return true;
  }

  private async acquireExamCookies(exam: Exam, activityId: number) {
    const candidateTypes: CourseType[] =
      this.name === 'exam'
        ? ['exam', 'learning_activity' as CourseType]
        : [this.name, 'exam', 'learning_activity' as CourseType];

    let lastErr: unknown;
    for (const t of candidateTypes) {
      try {
        const response = await course.activitiesRead(t, activityId);
        const cookies = response.headers['set-cookie'];
        if (cookies?.length) {
          exam.addCookies(
            cookies.flatMap((cookie) => {
              const raw = cookie.split(';');
              const eq = raw[0].indexOf('=');
              if (eq <= 0) return [];
              return { name: raw[0].slice(0, eq), value: raw[0].slice(eq + 1) };
            }),
          );
        }
        return;
      } catch (e: any) {
        lastErr = e;
        if (e?.response?.status === HttpStatusCode.NotFound) {
          continue;
        }
        throw e;
      }
    }

    throw new Error(
      `获取考试会话 Cookie 失败 (activityId=${activityId}): ${String(lastErr)}`,
    );
  }

  async exec(_page: Page) {
    if (!this.#courseInfo) {
      throw new Error('ExamProc.exec: courseInfo 未初始化（需先调用 condition）');
    }
    if (!AIModel.instance) {
      throw new Error('ExamProc.exec: AIModel 未初始化');
    }

    const exam = new Exam(this.#courseInfo.activityId);
    const subjectResolverList: Partial<Record<SubjectId, BaseSubjectResolver>> = {};
    const collectedSubmissionIds = new Set<number>();

    let q = await this.pullQuestions(
      exam,
      AIModel.instance,
      subjectResolverList,
      collectedSubmissionIds,
    );

    if (q) {
      // 获取 'BENSESSCC_TAG' Cookie（兼容 exam / classroom）
      await this.acquireExamCookies(exam, this.#courseInfo.activityId);
    }

    for (let retry = 0; q && retry <= this.maxRetries; retry++) {
      const { questions, examPaperInstanceId, examDistribute, total } = q;

      const { submissionId, expandedSubjects } =
        await exam.submissionsStorage(examDistribute);

      if (!submissionId) {
        throw new Error('ExamProc: 无法获取 submissionId');
      }

      // 站点只接受初始化答题记录时登记过的题目ID，其余一律报“存在非法的题目ID”
      const expandedUpdatedAt = new Map(
        expandedSubjects.map((s) => [s.subject_id, s.subject_updated_at]),
      );

      // 批量获取 AI 答案
      await this.batchPrefetchAnswers(questions, subjectResolverList, AIModel.instance);

      const answerSubjects = await Promise.all(
        questions.map(async (subject) => {
          const resolver = subjectResolverList[subject.id];

          if (!resolver) {
            console.error(subject);
            throw new Error(
              `Oops! impossible!! can't find resolver: ${subject.id} ${subject.type}`,
            );
          }

          const answerOptionIds = await resolver.getAnswer();
          const answerText = await resolver.getAnswerText();

          if (!resolver.isPass()) {
            console.log(
              chalk.bgGreenBright(
                `${' '.repeat(10)}${s2s[subject.type]} ${' '.repeat(10)}`,
              ),
            );

            console.log(subject.description);
            for (const [i, v] of subject.options.entries()) {
              console.log(`\t${indexToLabel(i)}. ${v.content}`);
            }

            const selectedSet = new Set(answerOptionIds);
            console.log(
              'AI 回答:',
              subject.options.flatMap(({ id }, i) =>
                selectedSet.has(id) ? indexToLabel(i) : [],
              ),
              answerOptionIds,
            );

            if (answerText) {
              console.log('AI 简答:', answerText);
            }

            console.log();
          }

          return {
            subjectId: subject.id,
            answerOptionIds,
            answerText,
            updatedAt: subject.last_updated_at,
          };
        }),
      );

      // 完形填空/匹配题的多个子题要合并成一条父题答案
      const mergedBySubject = new Map<SubjectId, (typeof answerSubjects)[number]>();
      for (const ans of answerSubjects) {
        const prev = mergedBySubject.get(ans.subjectId);
        if (prev) {
          prev.answerOptionIds = [...prev.answerOptionIds, ...ans.answerOptionIds];
        } else {
          mergedBySubject.set(ans.subjectId, {
            ...ans,
            answerOptionIds: [...ans.answerOptionIds],
          });
        }
      }

      // 验证 subjectId 有效性并去重
      const seenIds = new Set<SubjectId>();
      const uniqueAnswerSubjects = [...mergedBySubject.values()].filter((s) => {
        if (!s.subjectId || typeof s.subjectId !== 'number' || s.subjectId <= 0) {
          console.warn(
            `⚠️ 跳过无效的题目ID: ${s.subjectId}, type: ${typeof s.subjectId}`,
          );
          return false;
        }
        if (seenIds.has(s.subjectId)) {
          console.warn(`⚠️ 发现重复的题目ID: ${s.subjectId}，将跳过该重复项`);
          return false;
        }
        seenIds.add(s.subjectId);
        return true;
      });

      console.log('提交subjects ids:', uniqueAnswerSubjects.map((s) => s.subjectId));
      console.log('totalSubjects:', total, 'subjects.length:', uniqueAnswerSubjects.length);

      const legalSubjects = uniqueAnswerSubjects
        .filter((s) => expandedUpdatedAt.has(s.subjectId))
        .map((s) => ({
          ...s,
          updatedAt: expandedUpdatedAt.get(s.subjectId) ?? s.updatedAt,
        }));

      if (legalSubjects.length !== uniqueAnswerSubjects.length) {
        console.warn(
          `⚠️ 过滤掉 ${uniqueAnswerSubjects.length - legalSubjects.length} 个未在答题记录中登记的题目`,
        );
      }
      if (legalSubjects.length !== expandedSubjects.length) {
        console.warn(
          `⚠️ 警告：提交的题目数量 (${legalSubjects.length}) 不等于登记题目数 (${expandedSubjects.length})`,
        );
        legalSubjects.forEach((ans, idx) => {
          console.warn(
            `  [${idx}] ID: ${ans.subjectId}, 选项: ${ans.answerOptionIds.join(',') || '(空)'}, 文本: ${ans.answerText ? ans.answerText.substring(0, 30) : '(无)'}`,
          );
        });
      }

      const waitTime = total * 800 + 3000 + Math.random() * 1000;
      console.log((waitTime / 1000).toFixed(2), '秒后提交');
      await sleep(waitTime);

      await this.submitAnswer(
        exam,
        examPaperInstanceId,
        submissionId,
        legalSubjects,
        expandedSubjects.length,
      );
      this.#submittedOnce = true;

      q = await this.pullQuestions(
        exam,
        AIModel.instance,
        subjectResolverList,
        collectedSubmissionIds,
      );

      if (q) {
        if (retry >= this.maxRetries) {
          console.log('已达到最大重试次数, 结束本次考试');
          break;
        }

        console.log('分数未达预期, 重新执行');
        console.log('尝试次数:', retry + 1);

        const retryWaitTime = Math.min(90000, Math.max(15000, total * 1500));
        console.log((retryWaitTime / 1000).toFixed(1), '秒后重新开始答题');
        await sleep(retryWaitTime);
      }
    }
  }

  private async submitAnswer(
    exam: Exam,
    examPaperInstanceId: number,
    submissionId: number,
    subjects: Array<{
      subjectId: SubjectId;
      answerOptionIds: OptionId[];
      answerText?: string;
      updatedAt: string;
    }>,
    totalSubjects: number,
  ) {
    let counter = 8;
    let rateLimitWait = 10000;
    while (counter > 0) {
      try {
        return await exam.postSubmissions(
          examPaperInstanceId,
          submissionId,
          subjects,
          totalSubjects,
        );
      } catch (e) {
        if (
          e instanceof AxiosError &&
          e.response?.status === HttpStatusCode.TooManyRequests
        ) {
          console.log(`太多请求 (429), 等待${rateLimitWait / 1000}s后重试`);
          await sleep(rateLimitWait);
          rateLimitWait = Math.min(60000, rateLimitWait + 10000);
          counter--;
          continue;
        }

        if (
          e instanceof AxiosError &&
          e.response?.status === HttpStatusCode.BadRequest
        ) {
          const msg =
            (e.response.data && (e.response.data.message || e.response.data.error)) ||
            e.message;
          console.warn('提交答案返回 400:', msg);
          try {
            console.warn(
              '400 响应数据(截断):',
              JSON.stringify(e.response.data).slice(0, 800),
            );
          } catch {
            // ignore
          }
          throw e;
        }

        // 代理链路会间歇性重置连接；同一 submissionId 重放提交不会重复计分
        const networkError =
          e instanceof AxiosError &&
          !e.response &&
          ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE'].includes(String(e.code ?? ''));
        if (networkError) {
          console.warn(`提交答案网络中断 (${(e as AxiosError).code})，2s 后重试`);
          await sleep(2000);
          counter--;
          continue;
        }

        throw e;
      }
    }

    throw new Error('提交答案连续触发 429 限流，已达到最大重试次数');
  }

  private createSubjectResolverList(
    subjects: Awaited<ReturnType<typeof Exam.prototype.getDistribute>>['subjects'],
    aiModel: AIModel,
    englishMode: boolean,
  ) {
    const acc: Record<SubjectId, BaseSubjectResolver> = {};
    for (const subject of subjects) {
      if (subject.type === 'text') continue;
      acc[subject.id] = createResolver(subject.type, subject, aiModel, englishMode);
    }
    return acc;
  }

  private isEnglishExam(
    subjects: Awaited<ReturnType<typeof Exam.prototype.getDistribute>>['subjects'],
  ): boolean {
    let english = 0;
    let chinese = 0;
    for (const subject of subjects) {
      if (subject.type === 'text') continue;
      const parent =
        'parentDescription' in subject ? String(subject.parentDescription ?? '') : '';
      const text = `${parent} ${subject.description ?? ''}`;
      if (/[\u4e00-\u9fff]/.test(text)) chinese += 1;
      if ((text.match(/[A-Za-z]/g) ?? []).length >= 10) english += 1;
    }
    return english > chinese;
  }

  private getHistoryScore({
    exam_score: examScore,
    submissions,
  }: Awaited<ReturnType<typeof Exam.prototype.getSubmissions>>): [
      number | undefined,
      number | undefined,
    ] {
    if (examScore != void 0) {
      let newestIndex = 0;
      let newestTs = submissions?.[0]
        ? Date.parse(submissions[0].submitted_at)
        : 0;
      for (let i = 1; submissions && i < submissions.length; i++) {
        const ts = Date.parse(submissions[i].submitted_at);
        if (ts > newestTs) {
          newestTs = ts;
          newestIndex = i;
        }
      }

      let curScore: number | undefined = Number(submissions?.[newestIndex]?.score);
      curScore = Number.isNaN(curScore) ? void 0 : curScore;

      console.log(
        '分数(最新/最高/总分)[%]/总分:',
        `(${curScore ?? '?'}/${examScore}/${this.#totalPoints})[%]/${this.#totalScore}`,
      );

      return [curScore, examScore];
    }

    return [void 0, void 0];
  }

  private async pullQuestions(
    exam: Exam,
    aiModel: AIModel,
    subjectResolverList: Partial<Record<SubjectId, BaseSubjectResolver>>,
    collectedSubmissionIds: Set<number>,
  ) {
    const fetchSubmissions = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await exam.getSubmissions();
        } catch (e) {
          if (attempt >= 3) throw e;
          console.warn(
            `查询评分失败（第 ${attempt + 1} 次），${attempt + 1} 秒后重试: ${(e as Error).message}`,
          );
          await sleep(1000 * (attempt + 1));
        }
      }
    };

    let getSubmission = await fetchSubmissions();

    const pollDelays = [2000, 3000, 5000, 8000, 10000, 15000, 20000];
    for (
      let i = 0;
      i < pollDelays.length &&
      // 本轮尚未提交时 exam_score 必然为空，轮询只会白等 63 秒
      this.#submittedOnce &&
      (getSubmission.exam_score == null ||
        getSubmission.submissions?.some(({ score }) => score == null));
      i++
    ) {
      console.log(`等待系统评分 (${pollDelays[i] / 1000}s)...`);
      await sleep(pollDelays[i]);
      getSubmission = await fetchSubmissions();
    }

    const [_, examScore] = this.getHistoryScore(getSubmission);

    if (examScore === undefined) {
      console.warn(
        `⚠️ 未取到 exam_score，响应片段: ${JSON.stringify(getSubmission).slice(0, 800)}`,
      );
      // 已提交过但站点未返回分数（人工评阅或延迟出分），重答不会改善，避免空转
      if (Array.isArray(getSubmission.submissions) && getSubmission.submissions.length > 0) {
        console.log('ℹ️ 已提交但评分暂未返回，按已提交处理，不再重答');
        return null;
      }
      if (this.#submittedOnce) {
        console.log(
          `ℹ️ 提交后评分未返回（announce=${this.#announceStatus ?? 'unknown'}），按已提交处理（exam=${exam.activityId}）`,
        );
        return null;
      }
    }

    if (examScore !== undefined && examScore >= this.#totalPoints) {
      return null;
    }

    const getDistribute = await exam.getDistribute();

    if (!getDistribute || !Array.isArray(getDistribute.subjects)) {
      console.warn(
        '⚠️ getDistribute.subjects 不是数组，跳过该考试。响应片段：',
        JSON.stringify(getDistribute).slice(0, 1000),
      );
      return null;
    }

    const processedSubjects: Array<
      Awaited<ReturnType<typeof exam.getDistribute>>['subjects'][0] & {
        parentDescription?: string;
      }
    > = [];

    // 填空题同一段落按空位拆成多个 subject，描述相同；按出现顺序提示 AI 当前是第几个空
    const blankGroups = new Map<string, number>();

    for (const subject of getDistribute.subjects) {
      // 登记侧对纯文本题整条跳过，展开侧保持一致
      if (subject.type === 'text') continue;

      const options = (subject.options ?? []).map((opt) => ({
        ...opt,
        content: stripHtmlToText(opt.content ?? ''),
      }));

      const parsedDescription = stripHtmlToText(subject.description ?? '');

      if (
        Array.isArray(subject.sub_subjects) &&
        subject.sub_subjects.length > 0
      ) {
        for (const subSubject of subject.sub_subjects) {
          if (!subSubject.id || subSubject.id <= 0) continue;

          // 匹配题的选项挂在父题上，子题只有待匹配的词条
          const rawSubOptions = Array.isArray(subSubject.options) && subSubject.options.length > 0
            ? subSubject.options.map((opt) => ({
              ...opt,
              content: stripHtmlToText(opt.content ?? ''),
            }))
            : options;

          // 完形填空的子题选项常是 A/B/C 字母占位，真实词条写在父题描述末尾
          const labelMap = new Map<string, string>();
          for (const m of parsedDescription.matchAll(/^([A-Z])\.(.+)$/gm)) {
            if (!labelMap.has(m[1])) labelMap.set(m[1], m[2].trim());
          }
          const subOptions = rawSubOptions.map((opt) => {
            const label = opt.content.trim();
            const real = labelMap.get(label.toUpperCase());
            return real ? { ...opt, content: `${label}. ${real}` } : opt;
          });

          processedSubjects.push({
            ...subSubject,
            description: stripHtmlToText(subSubject.description ?? ''),
            options: subOptions,
            parentDescription: parsedDescription,
          });
        }
      } else {
        if (!subject.id || subject.id <= 0) continue;

        let blankHint = '';
        if (subject.type === 'fill_in_blank' && parsedDescription) {
          const seen = (blankGroups.get(parsedDescription) ?? 0) + 1;
          blankGroups.set(parsedDescription, seen);
          const total = getDistribute.subjects.filter(
            (s) =>
              s.type === 'fill_in_blank' &&
              stripHtmlToText(s.description ?? '') === parsedDescription,
          ).length;
          if (total > 1) {
            blankHint = `\n\n[空位] 本题对应第 ${seen} / ${total} 个空，只输出该空需要填入的单词或短语。`;
          }
        }

        processedSubjects.push({
          ...subject,
          description: parsedDescription + blankHint,
          options,
        });
      }
    }

    const compositeCount = getDistribute.subjects.filter(
      (s) => Array.isArray(s.sub_subjects) && s.sub_subjects.length > 0,
    ).length;
    if (compositeCount > 0) {
      console.log(
        `🧩 复合题 ${compositeCount} 组，展开后答案 ${processedSubjects.length} 条`,
      );
    }

    const srl = this.createSubjectResolverList(
      processedSubjects,
      aiModel,
      this.isEnglishExam(processedSubjects),
    );

    for (const id in srl) {
      if (!subjectResolverList[id]) {
        subjectResolverList[id] = srl[id];
      }
    }

    if (examScore !== undefined && getSubmission.submissions?.length) {
      const pendingIds = getSubmission.submissions
        .map((s) => s.id)
        .filter((id) => !collectedSubmissionIds.has(id));

      if (pendingIds.length > 0) {
        console.log(`正在并行收集 ${pendingIds.length} 条新历史考试答案...`);
        const details = await Promise.all(
          pendingIds.map(async (id) => ({
            id,
            detail: await exam.getSubmission(id),
          })),
        );
        for (const { id, detail } of details) {
          collectedSubmissionIds.add(id);
          await this.applySubmissionHistory(detail, subjectResolverList);
        }
      }
    }

    const questions = processedSubjects.filter(({ type }) => type !== 'text');

    return {
      questions,
      examPaperInstanceId: getDistribute.exam_paper_instance_id,
      subjects: processedSubjects,
      examDistribute: getDistribute,
      total: questions.length,
    };
  }

  private async applySubmissionHistory(
    detail: Awaited<ReturnType<Exam['getSubmission']>>,
    subjectResolverList: Partial<Record<SubjectId, BaseSubjectResolver>>,
  ) {
    const subjects = detail?.subjects_data?.subjects ?? [];
    const submittedSubjects = detail?.submission_data?.subjects ?? [];
    const scoreData = detail?.submission_score_data ?? {};

    const subjectMap = new Map(subjects.map((s) => [s.id, s]));

    for (const { subject_id, answer_option_ids } of submittedSubjects) {
      const resolver = subjectResolverList[subject_id];
      const subjectData = subjectMap.get(subject_id);
      if (!resolver || !subjectData) continue;

      const score = Number(scoreData[subject_id] ?? 0);
      const answerIds = Array.isArray(answer_option_ids) ? answer_option_ids : [];
      let filterOpts = answerIds;

      if (score != 0 && Array.isArray(subjectData.options)) {
        const chosenSet = new Set(answerIds);
        filterOpts = subjectData.options.flatMap(({ id }) =>
          chosenSet.has(id) ? [] : id,
        );
      }

      await resolver.addAnswerFilter(score, ...filterOpts).catch((e) => {
        console.warn(`⚠️ 应用历史答案过滤失败 (subject=${subject_id}):`, e);
      });
    }
  }

  private async checkExamRunnable(
    exam: Exam,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const examInfo = await exam.get();

    const submitLimit =
      [examInfo.submit_limit, examInfo.max_submit_times, examInfo.submission_limit,
      examInfo.attempt_limit].find((v) => typeof v === 'number') ?? null;
    const submittedCount = examInfo.submitted_count ?? examInfo.submitted_times ?? 0;
    const totalPoints = examInfo.total_points ?? 100;
    const announceScoreStatus = examInfo.announce_score_status;
    this.#announceStatus =
      announceScoreStatus == null ? undefined : String(announceScoreStatus);

    this.#totalScore = totalPoints;

    if (examInfo.is_closed || examInfo.is_closed_for_examinee || examInfo.submission_closed) {
      console.log(`考试已关闭 | ${examInfo.title ?? ''}`);
      return { ok: false, reason: '考试已关闭' };
    }

    console.log('完成标准:', examInfo.completion_criterion);
    console.log('标题:', examInfo.title);
    console.log('成绩比例:', examInfo.score_percentage);
    console.log('题目数:', examInfo.subjects_count);
    console.log('允许提交次数:', submitLimit, '(null=无限)');
    console.log('已经提交次数:', submittedCount);
    console.log('公布成绩:', announceScoreStatus);
    console.log('总分:', totalPoints);

    if (submitLimit !== null && submittedCount >= submitLimit) {
      console.log(`已达到提交次数上限 (${submittedCount}/${submitLimit})`);
      return { ok: false, reason: '已达到提交次数上限' };
    }

    console.log('检查考试题目类型...');
    const { subjects } = await exam.getSubjectsSummary(true);

    const nonTextSubjects = subjects.filter((s) => s.type !== 'text');
    const typeNames = nonTextSubjects.map((s) => s2s[s.type] ?? s.type);
    console.log('题目类型:', typeNames);

    const isSupportSubject = (v: (typeof subjects)[number]): boolean =>
      hasResolver(v.type) ||
      (v.type === 'random' &&
        Array.isArray(v.sub_subjects) &&
        v.sub_subjects.every(isSupportSubject));

    const unsupported = nonTextSubjects.filter((v) => !isSupportSubject(v));

    if (unsupported.length > 0) {
      console.log(
        '不支持的题目类型:',
        unsupported.map((v) => s2s[v.type] ?? v.type),
      );
      return { ok: false, reason: '题型暂不支持' };
    }

    return { ok: true };
  }

  private async batchPrefetchAnswers(
    questions: Array<{
      id: SubjectId;
      type: string;
      description: string;
      options: Array<{ id: OptionId; content: string }>;
    }>,
    subjectResolverList: Partial<Record<SubjectId, BaseSubjectResolver>>,
    aiModel: AIModel,
  ) {
    const batchRequests: BatchRequestItem[] = [];

    for (const question of questions) {
      const resolver = subjectResolverList[question.id];
      if (!resolver) continue;

      const reqData = resolver.getBatchRequestData();
      if (reqData) {
        batchRequests.push(reqData);
      }
    }

    if (batchRequests.length === 0) {
      console.log(chalk.gray('[批量AI] 所有题目已有答案，无需请求'));
      return;
    }

    const results = await aiModel.batchRequest(batchRequests);

    for (const [subjectId, result] of results) {
      subjectResolverList[subjectId]?.setPrefetchedResult(result);
    }
  }
}
