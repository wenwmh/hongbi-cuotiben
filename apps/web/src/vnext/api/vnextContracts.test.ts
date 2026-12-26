import { describe, expect, it, vi } from 'vitest';
import { RequestError, VersionConflict } from './client';
import { createLibraryClient } from './libraryBank';
import {
  createClassMistakeClient,
  createStudentMistakeClient,
  parseStudentMistakeFeed,
} from './mistakes';

function jsonResponse(body: unknown, status = 200, contentType = 'application/json; charset=utf-8') {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': contentType },
  });
}

describe('vNext default API clients contract (/api/vnext/*)', () => {
  it('使用 /api/vnext/ 前缀，拒绝 text/html 非 JSON 响应，并正确处理 409 / 403 / 空集合', async () => {
    const calls: string[] = [];
    const send = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/vnext/library') return jsonResponse({ taxonomy: [], questions: [] });
      if (url === '/api/vnext/mistakes/hub') return new Response('<html>SPA</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (url.includes('/tags')) return jsonResponse({ error: 'conflict' }, 409);
      if (url.includes('/student/mistakes')) return jsonResponse({ error: 'forbidden' }, 403);
      return jsonResponse({}, 404);
    });

    const lib = createLibraryClient(send as unknown as typeof fetch);
    const hub = createClassMistakeClient(send as unknown as typeof fetch);
    const stu = createStudentMistakeClient(send as unknown as typeof fetch);

    const empty = await lib.load();
    expect(empty).toEqual({ taxonomy: [], questions: [] });
    expect(calls[0]).toBe('/api/vnext/library');

    await expect(hub.loadHub({})).rejects.toThrow(RequestError);
    await expect(lib.updateTags('q1', { primary_node_id: null, secondary_node_ids: [], expected_version: 1 }))
      .rejects.toThrow(VersionConflict);
    await expect(stu.load({})).rejects.toMatchObject({ status: 403 });
  });

  it('支持讲评卷、个人二刷卷生成与完整归属定向重绘请求', async () => {
    const requests: { url: string; body: unknown }[] = [];
    const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/review-papers')) return jsonResponse({ paper_id: 'p1', title: '讲评卷', count: 2 });
      if (url.endsWith('/personal-drills')) return jsonResponse({ assessment_id: 'a1', title: '二刷卷', count: 1 });
      if (url.endsWith('/figure-redraw')) {
        return jsonResponse({ id: 'q1', version: 2, stem: '题干', figures: [], tags: [], figure_cards: [] });
      }
      return jsonResponse({}, 404);
    });

    const hub = createClassMistakeClient(send as unknown as typeof fetch);
    const lib = createLibraryClient(send as unknown as typeof fetch);

    expect(await hub.assembleReviewPaper({ term_id: 't1', source: 'homework', question_ids: ['q1', 'q2'] }))
      .toEqual({ paper_id: 'p1', title: '讲评卷', count: 2 });
    expect(await hub.generatePersonalDrill({ student_id: 's1', term_id: 't1', source: 'all', mistake_ids: ['m1'] }))
      .toEqual({ assessment_id: 'a1', title: '二刷卷', count: 1 });

    const updated = await lib.redrawFigure('q1', {
      figure_id: 'fig-opt-b',
      scope: 'option',
      option_key: 'B',
      panel_index: 1,
      instruction: '加大顶点字号',
      expected_version: 1,
    });
    expect(updated.version).toBe(2);
    expect(requests[2]).toEqual({
      url: '/api/vnext/questions/q1/figure-redraw',
      body: {
        figure_id: 'fig-opt-b',
        scope: 'option',
        option_key: 'B',
        panel_index: 1,
        instruction: '加大顶点字号',
        expected_version: 1,
      },
    });
  });

  it('parseStudentMistakeFeed 拒绝答案用途 SVG 与非公开配图字段，且禁止提升 show_answers=false', () => {
    const base = {
      student_name: '林思远',
      show_answers: false,
      terms: [{ id: 't1', name: '2026 秋季', is_current: true }],
      items: [{
        mistake_id: 'm1', term_id: 't1', stem: '题干',
        sources: ['homework'], wrong_count: 1, mastery_state: 'pending',
        figures: [{ scope: 'stem', panel_index: 1, panel_label: '图1', svg: '<svg viewBox="0 0 10 10"><path d="M0 0L5 5"/></svg>' }],
        answer: 'HIDDEN_ANS',
      }],
    };
    const parsed = parseStudentMistakeFeed(base);
    expect(parsed.show_answers).toBe(false);
    expect('answer' in parsed.items[0]).toBe(false);

    // Reject SVG with answer-purpose id
    expect(() => parseStudentMistakeFeed({
      ...base,
      items: [{
        ...base.items[0],
        figures: [{ scope: 'stem', panel_index: 1, panel_label: '图1', svg: '<svg id="answer_key" viewBox="0 0 10 10"><path d="M0 0L5 5"/></svg>' }],
      }],
    })).toThrow();

    // Reject panel with extra purpose metadata
    expect(() => parseStudentMistakeFeed({
      ...base,
      items: [{
        ...base.items[0],
        figures: [{ scope: 'stem', panel_index: 1, panel_label: '图1', purpose: 'solution', svg: '<svg viewBox="0 0 10 10"><path d="M0 0L5 5"/></svg>' }],
      }],
    })).toThrow();
  });

  it('R3-P2-01：严格校验 JSON media type（接受 application/json; charset=utf-8，拒绝 application/jsonp 与伪装 text/plain）', async () => {
    const send = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('t-ok')) {
        return jsonResponse({ class_name: '班', terms: [], class_mistakes: [], students: [] }, 200, 'application/json; charset=utf-8');
      }
      if (url.includes('t-jsonp')) {
        return jsonResponse({ class_name: '班', terms: [], class_mistakes: [], students: [] }, 200, 'application/jsonp; charset=utf-8');
      }
      return jsonResponse({ class_name: '班', terms: [], class_mistakes: [], students: [] }, 200, 'text/plain; note="application/json"');
    });

    const hub = createClassMistakeClient(send as unknown as typeof fetch);
    expect((await hub.loadHub({ termId: 't-ok' })).class_name).toBe('班');
    await expect(hub.loadHub({ termId: 't-jsonp' })).rejects.toMatchObject({ status: 422 });
    await expect(hub.loadHub({ termId: 't-plain' })).rejects.toMatchObject({ status: 422 });
  });

  it('R3-P1-04：按小问独立 option_media_mode 校验出卷资格（顶层有图+小问纯文字放行，小问缺图拦截）', async () => {
    const { isPaperEligible } = await import('./figureEligibility');
    const validSvg = '<svg viewBox="0 0 40 40"><path d="M2 30 L20 4 L38 30 Z"/></svg>';
    const fig = (key: string, partId?: string) => ({
      scope: 'option' as const,
      option_key: key,
      part_id: partId ?? null,
      panel_index: 1,
      panel_label: '',
      carrier: 'svg' as const,
      figure_kind: 'geometry' as const,
      svg_content: validSvg,
    });

    // Positive: top-level per_option_figures has valid figures + part p1 is text_only => eligible
    expect(isPaperEligible({
      option_media_mode: 'per_option_figures',
      parts: [{ id: 'p1', stem: '第一小问', option_media_mode: 'text_only' }],
      options: [
        { key: 'A', text: '顶层A' },
        { key: 'B', text: '顶层B' },
        { part_id: 'p1', key: 'A', text: '小问纯文字A' },
      ],
      figures: [fig('A'), fig('B')],
    })).toBe(true);

    // Negative: part p2 is per_option_figures but missing option figure => ineligible
    expect(isPaperEligible({
      option_media_mode: 'text_only',
      parts: [{ id: 'p2', stem: '第二小问', option_media_mode: 'per_option_figures' }],
      options: [
        { key: 'A', text: '顶层纯文字A' },
        { part_id: 'p2', key: 'A', text: '小问缺图A' },
      ],
      figures: [],
    })).toBe(false);
  });
});
