import { newAxiosInstance } from './axiosInstance.js';

const Api = newAxiosInstance();

type ForumTopic = { id: number; title: string };

type CategoryResponse = { topic_category?: { id?: number } };
type TopicsResponse = { result?: { topics?: ForumTopic[] } };

/** 取活动对应的讨论区 id（GET /api/forum/{activityId}/category） */
async function getCategoryId(activityId: number): Promise<number | undefined> {
  const res = await Api.get(`forum/${activityId}/category?fields=id,title`);
  const body = res.data as CategoryResponse;
  return body.topic_category?.id;
}

/** 列出讨论区主贴（GET /api/forum/categories/{categoryId}） */
async function listTopics(categoryId: number): Promise<ForumTopic[]> {
  const res = await Api.get(
    `forum/categories/${categoryId}?fields=id,title,created_by(id,name),created_at&page=1&page_size=20`,
  );
  const body = res.data as TopicsResponse;
  return body.result?.topics ?? [];
}

/** 发布主贴（POST /api/topics），站点按内容判重，仅在无主贴时调用 */
async function createTopic(
  categoryId: number,
  title: string,
  content: string,
): Promise<boolean> {
  const res = await Api.post('topics', { category_id: categoryId, title, content });
  return res.status === 200 || res.status === 201;
}

export { getCategoryId, listTopics, createTopic };
