import Course from './api/course.js';

interface ActivityInfo {
  id: number;
  title: string;
  semester: string;
  code: string;
  startDate: string;
  percent: string | null;
}

async function getActivities(): Promise<ActivityInfo[]> {
  const pageSize = 50;
  const maxPages = 20;
  const results: ActivityInfo[] = [];
  const seenIds = new Set<number>();

  for (let page = 1; page <= maxPages; page++) {
    const resp = await Course.getMyCourses(page, pageSize);
    const data = resp.data;
    if (!data || !Array.isArray(data.courses) || data.courses.length === 0) {
      break;
    }

    for (const course of data.courses) {
      if (!course || seenIds.has(course.id)) continue;
      seenIds.add(course.id);
      results.push({
        id: course.id,
        title: course.name ?? `课程 ${course.id}`,
        semester: course.semester?.name ?? '',
        code: course.course_code ?? '',
        startDate: course.start_date ?? '',
        percent: course.completeness ?? null,
      });
    }

    const totalPages = Number(data.pages ?? 0);
    if (totalPages > 0 && page >= totalPages) break;
    if (data.courses.length < pageSize) break;
  }

  return results;
}

export { ActivityInfo, getActivities };
