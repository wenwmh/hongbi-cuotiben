import {
  generationReport,
  replaceResult,
  searchPage,
  type GenerationCommand,
  type ReplaceQuestion,
  type SearchRequest,
} from '@hongbi/schema';
import { requestJson } from './api';

function post(url: string, body: unknown, signal?: AbortSignal) {
  return requestJson<unknown>(url, { method: 'POST', body: JSON.stringify(body), signal });
}

export const searchApi = {
  search: async (request: SearchRequest, signal: AbortSignal) =>
    searchPage.parse(await post('/v2/search', request, signal)),
  generation: async (request: GenerationCommand) =>
    generationReport.parse(await post('/admin/search-index/generations', request)),
  replace: async (paperId: string, itemId: string, request: ReplaceQuestion) => {
    const path = `/papers/${encodeURIComponent(paperId)}/questions/${encodeURIComponent(itemId)}/replace`;
    return replaceResult.parse(await post(path, request));
  },
};
