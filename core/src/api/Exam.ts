import { Axios, AxiosResponse, HttpStatusCode } from 'axios';
import { newAxiosInstance } from './axiosInstance.js';
import { API_BASE_URL } from '../config.js';

// true_or_false 判断题
// single_selection 单选题
// text 概要,一般用来分割不同类型题目, 或是题目选项描述
//   example:
//   一、单项选择题
//    ....
//   二、判断题
//    ....
// cloze 完形填空
// fill_in_blank 填空题
// matching 匹配题
// analysis 分析题
export type SubjectType =
  | 'random'
  | 'text'
  | 'true_or_false'
  | 'single_selection'
  | 'multiple_selection'
  | 'short_answer'
  | 'cloze'
  | 'fill_in_blank'
  | 'matching'
  | 'analysis';
export type SubjectId = number;
export type OptionId = number;

const RETRIABLE_NETWORK_CODES = ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE'];

// 读取 axios 网络错误的 code；非网络错误返回空串
function networkErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return '';
}

export default class {
  #activityId: number;
  #axios: Axios;

  get activityId() {
    return this.#activityId;
  }

  constructor(activityId: number) {
    this.#activityId = activityId;
    this.#axios = newAxiosInstance(`exams/${activityId}`);
    // 为了过检测
    this.#axios.defaults.headers.common['Referer'] =
      `${API_BASE_URL}/exam/${activityId}/subjects`;
  }

  addCookies(cookies: Array<{ name: string; value: string }>) {
    const headers = this.#axios.defaults.headers;
    const existing = String(headers.common['Cookie'] ?? '');
    const map = new Map<string, string>();
    for (const part of existing.split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
    }
    for (const cookie of cookies) {
      if (cookie.name && cookie.value != null) {
        map.set(cookie.name, cookie.value);
      }
    }
    headers.common['Cookie'] = Array.from(map.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async get() {
    const response = await this.#axios.get('');
    return response.data;
  }

  /**
    * 获取课程概述
    *
    * @param forAllSubjects 是否获取所有课程?
    *
    * @return
    * ```json
    * {
    *     "subjects": [
    *         {
    *             "has_audio": false,
    *             "id": 60022713245,
    *             "point": "25.0",
    *             "sub_subjects": [] // 如果type是random 那么这里是随机题目的类型
    *             "type": "true_or_false"
    *         },
    *         {
    *              "has_audio": false,
    *              "id": 60020719291,
    *              "point": "4.0",
    *              "sub_subjects": [
    *                  {
    *                      "point": "4.0",
    *                      "type": "single_selection"
    *                  },
    *                  {
    *                      "point": "4.0",
    *                      "type": "single_selection"
    *                  },
    *                  ...
    *              ],
    *              "type": "random"
    *          },
    *         ...
    *     ]
    * }
    * ```
    * */
  async getSubjectsSummary(forAllSubjects: boolean) {
    const response = await this.#axios.get('subjects-summary', {
      params: { forAllSubjects },
    });

    const subjectsSummary: {
      subjects: Array<{
        has_audio: boolean;
        id: SubjectId;
        point: string;
        sub_subjects: Array<any>;
        type: SubjectType;
      }>;
    } = response.data;

    return subjectsSummary;
  }

  /**
    * 获取所有提交记录
    *
    * @return
    * ```json
    * {
    *  "exam_final_score": null,
    *  "exam_score": 100.0, // 当前最高的得分
    *  "exam_score_rule": "highest",
    *  "submissions": [
    *      {
    *          "created_at": "2024-10-17T12:12:18Z",
    *          "exam_id": 60000512656,
    *          "exam_type_text": "测试试题",
    *          "id": 60092024720,
    *          "score": "100.0",
    *          "submitted_at": "2024-10-17T12:13:29Z"
    *      }
    *      ...
    *  ]
    * }
    * ```
    */
  async getSubmissions() {
    const response = await this.#axios
      .get('submissions')
      .catch((err: any) => {
        const status = err?.response?.status ?? err?.status;
        if (status == HttpStatusCode.NotFound) return { data: {} };
        throw err;
      });

    const submissions: {
      exam_final_score: number | undefined | null;
      exam_score: number | undefined;
      exam_score_rule: string | undefined;
      submissions:
      | Array<{
        created_at: string;
        exam_id: number;
        exam_type_text: string;
        id: SubjectId;
        score: string | null;
        submitted_at: string;
      }>
      | undefined;
    } = response.data;

    return submissions;
  }

  /**
    * 获取指定考试记录信息
    * @param id 考试记录id
    */
  async getSubmission(id: SubjectId) {
    const response = await this.#axios.get(`submissions/${id}`);
    const submission: {
      score: number;
      subjects_data: {
        subjects: Array<{
          id: SubjectId;
          description: string; // 标题
          point: string; // 分数 number 3.0
          type: SubjectType;
          options: Array<{
            content: string; // 题目选项内容
            id: OptionId;
            sort: number;
            type: SubjectType;
          }>;
        }>;
      };
      submission_data: {
        subjects: Array<{
          answer_option_ids: OptionId[];
          answer_text?: string; // 简答/填空/完形填空/分析题的答案文本
          subject_id: SubjectId;
          subject_updated_at: string;
        }>;
        // _fixed: boolean
      };
      submission_score_data: Record<SubjectId, string>; // string is float
    } = response.data;

    return submission;
  }

  /**
    * 获取题目描述
    * 不能重复获取, 一次考试获取一次
    * 只要一次验证错误这个就废了
    *
    * @return
    * ```json
    * {
    *  "exam_paper_instance_id": 60091054740,
    *  "subjects": [
    *    {
    *      "description": "<p>一、单项选择题<\p>",
    *      "id": 60022713235,
    *      "options": [],
    *      "point": "0.0",
    *      "type": "text"
    *    },
    *    {
    *      ...,
    *      "options": [
    *        {
    *          "content": "<p>社会主义核心价值观<p>"
    *          "id": 60060738293,
    *          "type": "text"
    *        },
    *        ...
    *      ],
    *      "point": "25.0",
    *      "type": "single_selection"
    *      ]
    *    },
    *    ...
    *  ]
    * }
    * ```
    */
  async getDistribute() {
    const response = await this.#axios.get('distribute');

    const distribute: {
      exam_paper_instance_id: number;
      subjects: Array<{
        // 题目组
        description: string; // 题目
        id: SubjectId;
        last_updated_at: string; // ISO time
        options: Array<{
          // 可选答案
          content: string; // 答案描述
          id: OptionId; // 答案id
          type: string; // 类型
        }>;
        point: string; // 得分百分比
        type: SubjectType;
        // 完形填空等复合题目的子题目
        sub_subjects?: Array<{
          description: string;
          id: SubjectId;
          last_updated_at: string;
          options: Array<{
            content: string;
            id: OptionId;
            type: string;
          }>;
          point: string;
          type: SubjectType;
          parent_id?: SubjectId;
        }>;
      }>;
    } = response.data;

    return distribute;
  }

  /**
    * 提交存储, 当开始答题需要调用, 消耗一次答题机会
    * 只是相当于标记已经开始答题
    * 只要一次验证错误这个就废了
    *
    * @see getDistribute
    *
    * @return 返回 { submissionId, expandedSubjects } 其中 expandedSubjects 包含了展开后的所有题目ID
    */
  async submissionsStorage(
    distribute: Awaited<ReturnType<typeof this.getDistribute>>,
  ): Promise<{
    submissionId: number | undefined;
    expandedSubjects: Array<{
      subject_id: SubjectId;
      subject_updated_at: string;
      answer_option_ids: OptionId[];
    }>;
  }> {
    const url = 'submissions/storage';
    let response = await this.#axios
      .get(url, { headers: { Connection: 'close' } })
      .catch(() => void 0);

    // 准备题目列表，展开 cloze 等复合题目的 sub_subjects
    const expandedSubjects: Array<{
      subject_id: SubjectId;
      subject_updated_at: string;
      answer_option_ids: OptionId[];
    }> = [];

    for (const subject of distribute.subjects) {
      if (subject.type === 'text') continue;

      // 如果有 sub_subjects（如 cloze），使用子题目代替主题目
      if (subject.sub_subjects && subject.sub_subjects.length > 0) {
        for (const subSubject of subject.sub_subjects) {
          if (!subSubject.id || subSubject.id <= 0) continue; // 过滤无效ID
          expandedSubjects.push({
            subject_id: subSubject.id,
            subject_updated_at: subSubject.last_updated_at,
            answer_option_ids: [],
          });
        }
      } else {
        if (!subject.id || subject.id <= 0) continue; // 过滤无效ID
        expandedSubjects.push({
          subject_id: subject.id,
          subject_updated_at: subject.last_updated_at,
          answer_option_ids: [],
        });
      }
    }

    if (
      !response ||
      response.status == HttpStatusCode.NotFound ||
      !response.data?.id
    ) {
      const payload = {
        exam_paper_instance_id: distribute.exam_paper_instance_id,
        exam_submission_id: null,
        subjects: expandedSubjects,
        progress: {
          answered_num: 0,
          total_subjects: expandedSubjects.length, // 使用展开后的实际题目数量
        },
      };
      // 同一 paper instance 重复初始化返回同一 submission，POST 可安全重放
      let networkAttempt = 0;
      while (true) {
        try {
          response = await this.#axios.post(url, payload, {
            headers: { Connection: 'close' },
          });
          break;
        } catch (e) {
          const code = networkErrorCode(e);
          if (networkAttempt >= 6 || !RETRIABLE_NETWORK_CODES.includes(code)) throw e;
          networkAttempt++;
          const delay = Math.min(10000, 2000 * networkAttempt);
          console.warn(`创建答题记录网络中断 (${code})，${delay / 1000}s 后重试`);
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    return {
      submissionId: response?.data['id'],
      expandedSubjects,
    };
  }

  /**
    * 提交答案, 不能频繁提交
    *
    * @param examPaperInstanceId 同 submissionStorage
    * @param examSubmissionId submissionStorage返回值
    * @param subjects 答案数组
    * @param totalSubjects 同 submissionStorage
    */
  async postSubmissions(
    examPaperInstanceId: number,
    examSubmissionId: number,
    subjects: Array<{
      subjectId: SubjectId;
      answerOptionIds: OptionId[];
      answerText?: string;
      updatedAt: string;
    }>,
    totalSubjects: number,
  ) {
    // 提交前连接常被 WAF 重置，重试到成功为止；站点对同一答题记录允许多次提交
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await this.#axios.post(
          'submissions',
          {
            exam_paper_instance_id: examPaperInstanceId,
            exam_submission_id: examSubmissionId,
            progress: {
              answered_num: subjects.length,
              total_subjects: totalSubjects,
            },
            reason: 'user',
            subjects: subjects.map((subject) => ({
              subject_id: subject.subjectId,
              answer_option_ids: subject.answerOptionIds,
              ...(subject.answerText ? { answer_text: subject.answerText } : {}),
              subject_updated_at: subject.updatedAt,
            })),
          },
          { headers: { Connection: 'close' } },
        );

        return response.data;
      } catch (e) {
        const code = networkErrorCode(e);
        if (!RETRIABLE_NETWORK_CODES.includes(code) || attempt >= 6) {
          throw e;
        }
        const delay = Math.min(10000, 2000 * attempt);
        console.log(`提交答案网络中断 (${code})，${delay / 1000}s 后重试`);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}
