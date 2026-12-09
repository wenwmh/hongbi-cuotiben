import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import type { PromptScope, Provider, User } from '@hongbi/schema';
import { newUser } from '@hongbi/schema';
import {
  ArrowRight,
  BookOpenText,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Edit3,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  PlugZap,
  Plus,
  Scale,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Zap,
} from 'lucide-react';
import { api, type PrefsPatchInput } from '@/lib/api';
import {
  buildPromptSelectOptions,
  resolveEffectiveDefaultPromptId,
  type PromptLoadState,
} from '@/lib/prompts';
import { formatDateTime, formatUsd } from '@/lib/format';
import { parseEnumParam, patchSearchParams } from '@/lib/urlState';
import {
  Badge,
  Button,
  Card,
  cn,
  DialogActionBar,
  EmptyState,
  Field,
  Input,
  ModalDialog,
  Select,
  Spinner,
} from '@/components/ui/primitives';
import { Checkbox, Switch } from '@/components/ui/controls';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { TRANSITION_SNAPPY } from '@/components/ui/motion';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';
import { PromptTemplatesSection } from './PromptTemplatesSection';

interface ProviderPreset {
  id: string;
  label: string;
  api: Provider['api'];
  baseUrl: string;
  modelHint: string;
  thinking: Provider['thinking'];
  embeddingHint?: string;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    modelHint: 'deepseek-chat',
    thinking: 'off',
  },
  {
    id: 'qwen',
    label: '通义千问（百炼）',
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelHint: 'qwen-vl-max-latest',
    thinking: 'off',
    embeddingHint: 'text-embedding-v3',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelHint: 'glm-4.5v',
    thinking: 'off',
    embeddingHint: 'embedding-3',
  },
  {
    id: 'ark',
    label: '豆包（火山方舟）',
    api: 'openai-completions',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelHint: 'doubao-1-5-vision-pro-32k',
    thinking: 'off',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    api: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelHint: 'Qwen/Qwen2.5-VL-72B-Instruct',
    thinking: 'off',
    embeddingHint: 'BAAI/bge-m3',
  },
  {
    id: 'gitee-ai',
    label: '模力方舟（免费 BGE-M3 向量）',
    api: 'openai-completions',
    baseUrl: 'https://ai.gitee.com/v1',
    modelHint: 'Qwen2.5-VL-72B-Instruct',
    thinking: 'off',
    embeddingHint: 'BAAI/bge-m3',
  },
  {
    id: 'kimi',
    label: 'Kimi（月之暗面）',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    modelHint: 'kimi-k2.5',
    thinking: 'off',
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    modelHint: 'gpt-5',
    thinking: 'medium',
    embeddingHint: 'text-embedding-3-small',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    modelHint: 'claude-sonnet-4-6',
    thinking: 'medium',
  },
  {
    id: 'google',
    label: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    modelHint: 'gemini-2.5-pro',
    thinking: 'medium',
  },
  {
    id: 'ollama',
    label: '本机 Ollama（仅管理员）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelHint: 'qwen2.5vl:7b',
    thinking: 'off',
    embeddingHint: 'bge-m3',
  },
];

const API_PROTOCOL_LABELS: Record<Provider['api'], string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
};

const EMBEDDING_MODE_LABELS: Record<'auto' | 'local' | 'provider' | 'rerank' | 'off', string> = {
  auto: '智能混合检索（推荐，免配置即可用）',
  local: '仅使用内置语义检索（免密钥、零费用）',
  provider: '仅使用外接向量模型通道（需下方指定引擎）',
  rerank: '本地粗筛 + 辅助聊天模型智能精排',
  off: '仅按关键词精确与模糊匹配（关闭语义检索）',
};

const SETTINGS_SECTION_IDS = ['models', 'grading', 'prompts', 'advanced'] as const;
type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSectionId;
  label: string;
  shortLabel: string;
  subtitle: string;
  icon: typeof Cpu;
}> = [
  {
    id: 'models',
    label: 'AI 引擎',
    shortLabel: 'AI 引擎',
    subtitle: 'AI 引擎与场景分配',
    icon: Cpu,
  },
  {
    id: 'grading',
    label: '批改与提取偏好',
    shortLabel: '批改偏好',
    subtitle: '阅卷预设与默认口径',
    icon: SlidersHorizontal,
  },
  {
    id: 'prompts',
    label: 'Prompt 模板库',
    shortLabel: 'Prompt 模板',
    subtitle: '系统预设与自定义口径',
    icon: BookOpenText,
  },
  {
    id: 'advanced',
    label: '检索与账号安全',
    shortLabel: '检索与安全',
    subtitle: '错题检索与登录密码',
    icon: ShieldCheck,
  },
];

const GRADING_PRESETS = [
  {
    id: 'light',
    title: '轻快作业',
    tag: '速度最快',
    description: '常规清晰度直接批改，速度最快，适合日常课后作业。',
    summary: '常规读图 · 直接评分 · 不额外复核',
    icon: Zap,
    patch: {
      defaultHighRes: false,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off' as const,
    },
  },
  {
    id: 'balanced',
    title: '标准均衡',
    tag: '日常推荐',
    description: '高清读图看清手写笔迹与几何图形，兼顾速度与准确率。',
    summary: '高清读图 · 直接评分 · 不额外复核',
    icon: Scale,
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: false,
      defaultRecheckMode: 'off' as const,
    },
  },
  {
    id: 'rigorous',
    title: '大考严谨',
    tag: '精度优先',
    description: '高清读图 + 无标准答案时先独立解题定评分标准 + 对高分与存疑题独立复核。',
    summary: '高清读图 · 先解后评 · 自动复核',
    icon: ShieldCheck,
    patch: {
      defaultHighRes: true,
      defaultSolveBeforeGrade: true,
      defaultRecheckMode: 'smart' as const,
    },
  },
] as const;

const DESKTOP_SETTINGS_BP = 1024;

type Role = User['role'];

interface ProviderFormState {
  name: string;
  api: Provider['api'];
  baseUrl: string;
  model: string;
  thinking: Provider['thinking'];
  embeddingModel: string;
  apiKey: string;
  shared: boolean;
  inputCost: string;
  outputCost: string;
}

const THINKING_LABELS: Record<Provider['thinking'], string> = {
  off: '关闭（最快）',
  minimal: '极低（minimal）',
  low: '低（low）',
  medium: '中（medium · 推荐）',
  high: '高（high · 复杂推导）',
  xhigh: '极高（xhigh · 深度推理）',
};

const EMPTY_PROVIDER: ProviderFormState = {
  name: '',
  api: 'openai-completions',
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  thinking: 'off',
  embeddingModel: '',
  apiKey: '',
  shared: false,
  inputCost: '0',
  outputCost: '0',
};

export function SettingsPage({ mode }: { mode: 'settings' | 'admin' }) {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const navGroupId = useId();

  const [isDesktopLayout, setIsDesktopLayout] = useState(
    () => (typeof window === 'undefined' ? true : window.innerWidth >= DESKTOP_SETTINGS_BP),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsDesktopLayout(window.innerWidth >= DESKTOP_SETTINGS_BP);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const activeSection: SettingsSectionId = parseEnumParam(
    searchParams.get('section'),
    SETTINGS_SECTION_IDS,
    'models',
  );
  const setActiveSection = (next: SettingsSectionId) => {
    patchSearchParams(setSearchParams, { section: next === 'models' ? null : next });
  };

  const meQuery = useQuery({ queryKey: ['me'], queryFn: api.me });
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: api.listProviders,
    enabled: mode === 'settings',
  });
  const promptTemplatesQuery = useQuery({
    queryKey: ['prompt-templates'],
    queryFn: () => api.listPromptTemplates(),
    enabled: mode === 'settings',
  });
  const usersQuery = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: api.listUsers,
    enabled: mode === 'admin',
  });

  const [routingManuallyToggled, setRoutingManuallyToggled] = useState<boolean | null>(null);

  const [providerModalOpen, setProviderModalOpen] = useState(false);
  const saveProviderPendingRef = useRef(false);
  const [editingProvider, setEditingProvider] = useState<Provider | null>(null);
  const [form, setForm] = useState<ProviderFormState>(EMPTY_PROVIDER);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [providerFieldErrors, setProviderFieldErrors] = useState<
    Partial<Record<'name' | 'baseUrl' | 'model' | 'apiKey', string>>
  >({});
  const [providerFormError, setProviderFormError] = useState<string>();
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; durationMs: number; at: string }>>({});
  const [deletingProvider, setDeletingProvider] = useState<Provider | null>(null);
  const [deleteProviderError, setDeleteProviderError] = useState<string>();
  const deleteProviderLock = useSubmitLock();
  const [pendingUserAction, setPendingUserAction] = useState<{
    id: string;
    username: string;
    title: string;
    description: string;
    body: { role?: Role; disabled?: boolean };
  } | null>(null);
  const [pendingUserActionError, setPendingUserActionError] = useState<string>();
  const pendingUserActionLock = useSubmitLock();

  const [newUserOpen, setNewUserOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<Role>('teacher');
  const [newUserFieldErrors, setNewUserFieldErrors] = useState<{ username?: string; password?: string }>({});
  const [newUserFormError, setNewUserFormError] = useState<string>();
  const newUserLock = useSubmitLock();
  const [resetPasswordUserId, setResetPasswordUserId] = useState<string | null>(null);
  const [resetPasswordText, setResetPasswordText] = useState('');
  const [resetPasswordFieldError, setResetPasswordFieldError] = useState<string>();
  const [resetPasswordFormError, setResetPasswordFormError] = useState<string>();
  const resetPasswordLock = useSubmitLock();
  const [oldPassword, setOldPassword] = useState('');
  const [nextSelfPassword, setNextSelfPassword] = useState('');
  const [confirmSelfPassword, setConfirmSelfPassword] = useState('');
  const [passwordFieldErrors, setPasswordFieldErrors] = useState<
    Partial<Record<'oldPassword' | 'nextPassword' | 'confirmPassword', string>>
  >({});

  const me = meQuery.data;
  const usableProviders = useMemo(
    () => (providersQuery.data ?? []).filter((p) => !me || p.ownerId === me.id || p.shared),
    [providersQuery.data, me],
  );
  const hasExplicitScenarioRouting = Boolean(
    me?.prefs.paperProviderId || me?.prefs.recheckProviderId || me?.prefs.helperProviderId,
  );
  const shouldAutoExpandRouting = usableProviders.length >= 2 || hasExplicitScenarioRouting;
  const routingExpanded = routingManuallyToggled ?? shouldAutoExpandRouting;

  const gradeTemplates = useMemo(
    () => (promptTemplatesQuery.data ?? []).filter((t) => t.scope === 'grade'),
    [promptTemplatesQuery.data],
  );
  const extractTemplates = useMemo(
    () => (promptTemplatesQuery.data ?? []).filter((t) => t.scope === 'extract_paper'),
    [promptTemplatesQuery.data],
  );
  const effectiveGradePromptId = useMemo(
    () => resolveEffectiveDefaultPromptId('grade', me?.prefs, gradeTemplates),
    [me?.prefs, gradeTemplates],
  );
  const effectiveExtractPromptId = useMemo(
    () => resolveEffectiveDefaultPromptId('extract_paper', me?.prefs, extractTemplates),
    [me?.prefs, extractTemplates],
  );
  const promptTemplatesLoadState: PromptLoadState = promptTemplatesQuery.isLoading
    ? 'loading'
    : promptTemplatesQuery.isError
      ? 'error'
      : 'ready';
  const gradePromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        gradeTemplates,
        'grade',
        effectiveGradePromptId,
        undefined,
        effectiveGradePromptId,
        promptTemplatesLoadState,
      ),
    [gradeTemplates, effectiveGradePromptId, promptTemplatesLoadState],
  );
  const extractPromptOptions = useMemo(
    () =>
      buildPromptSelectOptions(
        extractTemplates,
        'extract_paper',
        effectiveExtractPromptId,
        undefined,
        effectiveExtractPromptId,
        promptTemplatesLoadState,
      ),
    [extractTemplates, effectiveExtractPromptId, promptTemplatesLoadState],
  );

  const currentHighRes = Boolean(me?.prefs.defaultHighRes);
  const currentSolveBeforeGrade = Boolean(me?.prefs.defaultSolveBeforeGrade);
  const currentRecheckSmart = me?.prefs.defaultRecheckMode === 'smart';

  const activeGradingPresetId = useMemo(() => {
    for (const preset of GRADING_PRESETS) {
      if (
        preset.patch.defaultHighRes === currentHighRes &&
        preset.patch.defaultSolveBeforeGrade === currentSolveBeforeGrade &&
        (preset.patch.defaultRecheckMode === 'smart') === currentRecheckSmart
      ) {
        return preset.id;
      }
    }
    return null;
  }, [currentHighRes, currentSolveBeforeGrade, currentRecheckSmart]);

  const openCreateProvider = () => {
    setEditingProvider(null);
    setForm(EMPTY_PROVIDER);
    setSelectedPresetId(null);
    setNameManuallyEdited(false);
    setShowApiKey(false);
    setProviderFieldErrors({});
    setProviderFormError(undefined);
    setProviderModalOpen(true);
  };

  const openEditProvider = (p: Provider) => {
    setEditingProvider(p);
    setSelectedPresetId(null);
    setNameManuallyEdited(true);
    setShowApiKey(false);
    setForm({
      name: p.name,
      api: p.api,
      baseUrl: p.baseUrl,
      model: p.model,
      thinking: p.thinking ?? 'off',
      embeddingModel: p.embeddingModel ?? '',
      apiKey: '',
      shared: p.shared,
      inputCost: String(p.inputCost),
      outputCost: String(p.outputCost),
    });
    setProviderFieldErrors({});
    setProviderFormError(undefined);
    setProviderModalOpen(true);
  };

  const saveProviderMutation = useMutation({
    mutationFn: async () => {
      const inputCost = Number(form.inputCost || 0);
      const outputCost = Number(form.outputCost || 0);
      if (editingProvider) {
        const patch: Record<string, unknown> = {};
        if (form.name.trim() !== editingProvider.name) patch.name = form.name.trim();
        if (form.api !== editingProvider.api) patch.api = form.api;
        if (form.baseUrl.trim() !== editingProvider.baseUrl) patch.baseUrl = form.baseUrl.trim();
        if (form.model.trim() !== editingProvider.model) patch.model = form.model.trim();
        if (form.thinking !== (editingProvider.thinking ?? 'off')) patch.thinking = form.thinking;
        const nextEmbed = form.embeddingModel.trim();
        const prevEmbed = editingProvider.embeddingModel ?? '';
        if (nextEmbed !== prevEmbed) patch.embeddingModel = nextEmbed ? nextEmbed : null;
        if (form.apiKey.trim()) patch.apiKey = form.apiKey.trim();
        if (form.shared !== editingProvider.shared) patch.shared = form.shared;
        if (inputCost !== editingProvider.inputCost) patch.inputCost = inputCost;
        if (outputCost !== editingProvider.outputCost) patch.outputCost = outputCost;
        return api.updateProvider(editingProvider.id, patch);
      }
      return api.createProvider({
        name: form.name.trim(),
        api: form.api,
        baseUrl: form.baseUrl.trim(),
        model: form.model.trim(),
        thinking: form.thinking,
        embeddingModel: form.embeddingModel.trim() || null,
        apiKey: form.apiKey.trim(),
        shared: form.shared,
        inputCost,
        outputCost,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      setProviderModalOpen(false);
      push(editingProvider ? 'AI 引擎配置已更新' : '已接入 AI 引擎', 'success');
    },
    onError: (err) => setProviderFormError((err as Error).message),
    onSettled: () => {
      saveProviderPendingRef.current = false;
    },
  });

  const closeProviderDialog = () => {
    if (saveProviderPendingRef.current) return;
    setProviderModalOpen(false);
    setProviderFieldErrors({});
    setProviderFormError(undefined);
  };
  const clearProviderFieldError = (field: 'name' | 'baseUrl' | 'model' | 'apiKey') => {
    setProviderFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const deleteProviderMutation = useMutation({
    mutationFn: (id: string) => api.deleteProvider(id),
    onSuccess: () => {
      setDeletingProvider(null);
      setDeleteProviderError(undefined);
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      push('AI 引擎已删除', 'info');
    },
    onError: (err) => setDeleteProviderError((err as Error).message),
    onSettled: () => deleteProviderLock.release(),
  });

  const testProviderMutation = useMutation({
    mutationFn: async (id: string) => {
      setTestingId(id);
      const started = performance.now();
      const res = await api.testProvider(id);
      return { id, res, durationMs: Math.round(performance.now() - started) };
    },
    onSuccess: ({ id, durationMs }) => {
      setTestResults((prev) => ({
        ...prev,
        [id]: { ok: true, durationMs, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) },
      }));
      push(`连通性测试通过（${durationMs} ms），模型可正常响应`, 'success');
    },
    onError: (err, id) => {
      setTestResults((prev) => ({
        ...prev,
        [id]: { ok: false, durationMs: 0, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) },
      }));
      push(`连通测试失败：${(err as Error).message}`, 'error');
    },
    onSettled: () => setTestingId(null),
  });

  const updatePrefsMutation = useMutation({
    mutationFn: (body: PrefsPatchInput) => api.updatePrefs(body),
    onSuccess: (updated) => {
      queryClient.setQueryData(['me'], updated);
      push('个人模型与阅卷偏好已保存', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const handleSetDefaultPrompt = (scope: PromptScope, templateId: string) => {
    updatePrefsMutation.mutate(
      scope === 'grade'
        ? { defaultGradePromptId: templateId }
        : { defaultExtractPromptId: templateId },
    );
  };

  const changePasswordMutation = useMutation({
    mutationFn: () => api.updatePassword({ oldPassword, newPassword: nextSelfPassword }),
    onSuccess: () => {
      setOldPassword('');
      setNextSelfPassword('');
      setConfirmSelfPassword('');
      setPasswordFieldErrors({});
      push('密码修改成功，其他设备的旧登录态已自动吊销', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const createUserMutation = useMutation({
    mutationFn: (vars: { username: string; password: string; role: Role }) =>
      api.createUser(vars),
    onSuccess: (u) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      setNewUserOpen(false);
      setNewUsername('');
      setNewPassword('');
      setNewUserFieldErrors({});
      setNewUserFormError(undefined);
      push(`已创建账号「${u.username}」`, 'success');
    },
    onError: (err) => setNewUserFormError((err as Error).message),
    onSettled: () => newUserLock.release(),
  });

  const patchUserMutation = useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: { role?: Role; disabled?: boolean; password?: string };
      source?: 'resetPassword' | 'confirmAction' | 'inline';
    }) => api.updateUser(id, body),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      if (vars.source === 'resetPassword') {
        setResetPasswordUserId(null);
        setResetPasswordText('');
        setResetPasswordFieldError(undefined);
        setResetPasswordFormError(undefined);
      } else if (vars.source === 'confirmAction') {
        setPendingUserAction(null);
        setPendingUserActionError(undefined);
      }
      push('账号变更已生效（关联会话已自动吊销）', 'success');
    },
    onError: (err, vars) => {
      const msg = (err as Error).message;
      if (vars.source === 'resetPassword') setResetPasswordFormError(msg);
      else if (vars.source === 'confirmAction') setPendingUserActionError(msg);
      else push(msg, 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (vars.source === 'resetPassword') resetPasswordLock.release();
      else if (vars.source === 'confirmAction') pendingUserActionLock.release();
    },
  });

  if (mode === 'admin') {
    const users = usersQuery.data ?? [];
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <header className="flex shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-7 py-4">
          <div>
            <h1 className="flex items-center gap-2 font-display text-xl font-semibold">
              <ShieldCheck className="h-5 w-5 text-[var(--brand)]" />
              用户与权限管理
            </h1>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              创建教师/学生/管理员账号；修改角色、停用或重置密码时会立即吊销目标账号的在线会话
            </p>
          </div>
          <Button
            variant="primary"
            onClick={() => {
              setNewUserFieldErrors({});
              setNewUserFormError(undefined);
              setNewUserOpen(true);
            }}
          >
            <UserPlus className="h-4 w-4" />
            新建账号
          </Button>
        </header>

        <div className="flex-1 overflow-y-auto px-7 py-6">
          <Card className="overflow-hidden">
            {usersQuery.isLoading ? (
              <div className="flex items-center justify-center py-12 text-xs text-[var(--ink-muted)]">
                <Spinner className="mr-2" />
                正在加载用户列表…
              </div>
            ) : usersQuery.isError ? (
              <div className="p-8 text-center text-xs text-[var(--verdict-wrong)] space-y-2">
                <p>加载用户列表失败：{(usersQuery.error as Error).message}</p>
                <Button size="sm" variant="secondary" onClick={() => void usersQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-default)] bg-[var(--bg-subtle)] text-[11px] text-[var(--ink-secondary)]">
                  <tr>
                    <th className="px-5 py-3">用户名</th>
                    <th className="px-5 py-3">角色</th>
                    <th className="px-5 py-3">状态</th>
                    <th className="px-5 py-3">用量概览</th>
                    <th className="px-5 py-3">创建时间</th>
                    <th className="px-5 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-default)]">
                  {users.map((u) => {
                    const isSelf = u.id === me?.id;
                    return (
                      <tr key={u.id}>
                        <td className="px-5 py-3 font-medium text-[var(--ink-primary)]">
                          {u.username} {isSelf && <Badge tone="info">当前账号</Badge>}
                        </td>
                        <td className="px-5 py-3">
                          <Select
                            aria-label={`账号 ${u.username} 角色`}
                            disabled={isSelf || patchUserMutation.isPending}
                            value={u.role}
                            onValueChange={(nextRole) => {
                              const roleVal = nextRole as Role;
                              if (roleVal === u.role) return;
                              if (roleVal === 'admin') {
                                setPendingUserActionError(undefined);
                                setPendingUserAction({
                                  id: u.id,
                                  username: u.username,
                                  title: `确认将「${u.username}」提升为系统管理员？`,
                                  description: '管理员拥有用户管理与内网模型配置权限；变更角色后该账号现有登录会话将立即吊销。',
                                  body: { role: roleVal },
                                });
                              } else {
                                patchUserMutation.mutate({ id: u.id, body: { role: roleVal }, source: 'inline' });
                              }
                            }}
                            className="h-7 w-28 text-xs"
                          >
                            <option value="teacher">教师</option>
                            <option value="student">学生</option>
                            <option value="admin">管理员</option>
                          </Select>
                        </td>
                        <td className="px-5 py-3">
                          <Badge tone={u.disabled ? 'wrong' : 'correct'}>
                            {u.disabled ? '已停用' : '正常'}
                          </Badge>
                        </td>
                        <td className="px-5 py-3 font-mono-data text-[11px] text-[var(--ink-secondary)]">
                          {u.stats ? (
                            <div className="space-y-0.5">
                              <p>
                                {u.stats.batches} 批 · {u.stats.submissions} 卷 · {u.stats.mistakes} 错题
                              </p>
                              <p className="text-[10px] text-[var(--ink-muted)]">
                                {u.stats.totalTokens.toLocaleString()} tok
                                {u.stats.estimatedCostUsd > 0 ? ` · ${formatUsd(u.stats.estimatedCostUsd)}` : ''}
                              </p>
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-5 py-3 font-mono-data text-[var(--ink-muted)]">
                          {formatDateTime(u.createdAt)}
                        </td>
                        <td className="px-5 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setResetPasswordUserId(u.id);
                                setResetPasswordText('');
                                setResetPasswordFieldError(undefined);
                                setResetPasswordFormError(undefined);
                              }}
                            >
                              <KeyRound className="h-3.5 w-3.5" />
                              重置密码
                            </Button>
                            <Button
                              size="sm"
                              variant={u.disabled ? 'secondary' : 'ghost'}
                              disabled={isSelf || patchUserMutation.isPending}
                              onClick={() => {
                                if (!u.disabled) {
                                  setPendingUserActionError(undefined);
                                  setPendingUserAction({
                                    id: u.id,
                                    username: u.username,
                                    title: `确认停用账号「${u.username}」？`,
                                    description: '停用后该账号所有在线登录会话将立即失效，且无法继续登录或运行后台任务。',
                                    body: { disabled: true },
                                  });
                                } else {
                                  patchUserMutation.mutate({
                                    id: u.id,
                                    body: { disabled: false },
                                    source: 'inline',
                                  });
                                }
                              }}
                            >
                              {u.disabled ? '启用' : '停用'}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
        </div>

        <ModalDialog
          open={newUserOpen}
          preventClose={createUserMutation.isPending || newUserLock.locked}
          onOpenChange={(open) => {
            if (!open && (createUserMutation.isPending || newUserLock.locked)) return;
            setNewUserOpen(open);
            if (!open) {
              setNewUserFieldErrors({});
              setNewUserFormError(undefined);
            }
          }}
          title="新建系统账号"
          footer={
            <DialogActionBar error={newUserFormError}>
              <Button
                type="button"
                variant="secondary"
                disabled={createUserMutation.isPending || newUserLock.locked}
                onClick={() => {
                  setNewUserOpen(false);
                  setNewUserFieldErrors({});
                  setNewUserFormError(undefined);
                }}
              >
                取消
              </Button>
              <Button
                type="submit"
                form="admin-create-user-form"
                variant="primary"
                loading={createUserMutation.isPending || newUserLock.locked}
              >
                创建账号
              </Button>
            </DialogActionBar>
          }
        >
          <form
            id="admin-create-user-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (newUserLock.lockedRef.current) return;
              const normalizedUsername = newUsername.trim().toLowerCase();
              const errors: { username?: string; password?: string } = {};
              if (!newUser.shape.username.safeParse(normalizedUsername).success) {
                errors.username = '用户名需为 3–64 位小写字母、数字或 _ . -';
              }
              if (!newUser.shape.password.safeParse(newPassword).success) {
                errors.password = '初始密码长度须为 12–256 位';
              }
              setNewUserFieldErrors(errors);
              setNewUserFormError(undefined);
              const firstInvalid = errors.username
                ? 'admin-new-username'
                : errors.password
                  ? 'admin-new-password'
                  : null;
              if (firstInvalid) {
                window.setTimeout(() => document.getElementById(firstInvalid)?.focus(), 0);
                return;
              }
              newUserLock.trigger(() => {
                createUserMutation.mutate({
                  username: normalizedUsername,
                  password: newPassword,
                  role: newRole,
                });
              });
            }}
            className="space-y-3"
          >
            <Field
              id="admin-new-username"
              label="用户名（3–64 位小写字母/数字/._-）"
              required
              error={newUserFieldErrors.username}
            >
              <Input
                value={newUsername}
                onChange={(e) => {
                  setNewUsername(e.target.value);
                  if (newUserFieldErrors.username) {
                    setNewUserFieldErrors((prev) => ({ ...prev, username: undefined }));
                  }
                }}
                autoFocus
              />
            </Field>
            <Field
              id="admin-new-password"
              label="初始密码（12–256 位）"
              required
              error={newUserFieldErrors.password}
            >
              <Input
                type="password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (newUserFieldErrors.password) {
                    setNewUserFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
              />
            </Field>
            <Field label="账号角色">
              <Select aria-label="账号角色" value={newRole} onChange={(e) => setNewRole(e.target.value as Role)}>
                <option value="teacher">教师</option>
                <option value="student">学生</option>
                <option value="admin">管理员</option>
              </Select>
            </Field>
          </form>
        </ModalDialog>

        <ModalDialog
          open={Boolean(resetPasswordUserId)}
          preventClose={patchUserMutation.isPending || resetPasswordLock.locked}
          onOpenChange={(v) => {
            if (!v && (patchUserMutation.isPending || resetPasswordLock.locked)) return;
            if (!v) {
              setResetPasswordUserId(null);
              setResetPasswordFieldError(undefined);
              setResetPasswordFormError(undefined);
            }
          }}
          title="重置账号密码"
          description="重置后该用户所有现有登录会话将立即失效。"
          footer={
            <DialogActionBar error={resetPasswordFormError}>
              <Button
                type="button"
                variant="secondary"
                disabled={patchUserMutation.isPending || resetPasswordLock.locked}
                onClick={() => {
                  setResetPasswordUserId(null);
                  setResetPasswordFieldError(undefined);
                  setResetPasswordFormError(undefined);
                }}
              >
                取消
              </Button>
              <Button
                type="submit"
                form="admin-reset-password-form"
                variant="primary"
                loading={patchUserMutation.isPending || resetPasswordLock.locked}
              >
                确认重置
              </Button>
            </DialogActionBar>
          }
        >
          <form
            id="admin-reset-password-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!resetPasswordUserId || resetPasswordLock.lockedRef.current) return;
              if (!newUser.shape.password.safeParse(resetPasswordText).success) {
                setResetPasswordFieldError('新密码长度必须为 12–256 位');
                setResetPasswordFormError(undefined);
                window.setTimeout(() => document.getElementById('admin-reset-password-input')?.focus(), 0);
                return;
              }
              setResetPasswordFieldError(undefined);
              setResetPasswordFormError(undefined);
              resetPasswordLock.trigger(() => {
                patchUserMutation.mutate({
                  id: resetPasswordUserId,
                  body: { password: resetPasswordText },
                  source: 'resetPassword',
                });
              });
            }}
            className="space-y-3"
          >
            <Field
              id="admin-reset-password-input"
              label="新密码（12–256 位）"
              required
              error={resetPasswordFieldError}
            >
              <Input
                type="password"
                value={resetPasswordText}
                onChange={(e) => {
                  setResetPasswordText(e.target.value);
                  if (resetPasswordFieldError) setResetPasswordFieldError(undefined);
                }}
                placeholder="请输入新密码（12–256 位）"
                autoFocus
              />
            </Field>
          </form>
        </ModalDialog>

        <ConfirmDialog
          open={Boolean(pendingUserAction)}
          onOpenChange={(v) => {
            if (!v && (patchUserMutation.isPending || pendingUserActionLock.locked)) return;
            if (!v) {
              setPendingUserAction(null);
              setPendingUserActionError(undefined);
            }
          }}
          title={pendingUserAction?.title ?? ''}
          description={pendingUserAction?.description}
          confirmLabel="确认变更"
          loading={patchUserMutation.isPending || pendingUserActionLock.locked}
          error={pendingUserActionError}
          onConfirm={() => {
            if (!pendingUserAction) return;
            setPendingUserActionError(undefined);
            pendingUserActionLock.trigger(() => {
              patchUserMutation.mutate({
                id: pendingUserAction.id,
                body: pendingUserAction.body,
                source: 'confirmAction',
              });
            });
          }}
        />
      </div>
    );
  }

  const providers = providersQuery.data ?? [];
  const isSingleProvider = providers.length === 1;

  const renderProviderBadges = (p: Provider, isDefault: boolean, isMine: boolean) => (
    <div className="flex flex-wrap items-center gap-1.5">
      {isDefault && <Badge tone="correct">默认</Badge>}
      {p.thinking && p.thinking !== 'off' && (
        <Badge tone="review">推理: {p.thinking}</Badge>
      )}
      {p.shared && <Badge tone="info">全员共享</Badge>}
      {!isMine && !p.shared && <Badge tone="neutral">他人私有（仅管理）</Badge>}
      {p.hasApiKey && (
        <Badge tone="neutral">
          <CheckCircle2 className="h-3 w-3 text-[var(--verdict-correct)]" />
          密钥已加密
        </Badge>
      )}
    </div>
  );

  const renderSingleProviderCard = (p: Provider) => {
    const isDefault = me?.prefs.providerId === p.id;
    const isMine = !me || p.ownerId === me.id;
    const canManage = isMine || me?.role === 'admin';
    const result = testResults[p.id];

    return (
      <Card
        key={p.id}
        data-testid="provider-hero-card"
        className="overflow-hidden border-[var(--border-strong)]/80"
      >
        <div className="flex flex-col gap-5 p-6 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 flex-1 space-y-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="font-display text-lg font-semibold tracking-tight text-[var(--ink-primary)]">
                  {p.name}
                </h3>
                {renderProviderBadges(p, isDefault, isMine)}
              </div>
              <p className="font-mono-data text-xs text-[var(--ink-secondary)]">
                {p.model}
                <span className="mx-1.5 text-[var(--border-strong)]">·</span>
                {API_PROTOCOL_LABELS[p.api]}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-3 sm:grid-cols-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-[11px] text-[var(--ink-muted)]">服务地址</p>
                <p
                  className="truncate font-mono-data text-xs text-[var(--ink-primary)]"
                  title={p.baseUrl}
                >
                  {p.baseUrl}
                </p>
              </div>
              <div className="min-w-0 space-y-0.5">
                <p className="text-[11px] text-[var(--ink-muted)]">单价（$/1M Token）</p>
                <p className="font-mono-data text-xs text-[var(--ink-primary)]">
                  输入 ${p.inputCost} / 输出 ${p.outputCost}
                </p>
              </div>
              <div className="min-w-0 space-y-0.5">
                <p className="text-[11px] text-[var(--ink-muted)]">向量模型</p>
                <p className="truncate font-mono-data text-xs text-[var(--ink-secondary)]">
                  {p.embeddingModel || '未单独指定（使用内置检索）'}
                </p>
              </div>
            </div>

            {result && (
              <div
                className={cn(
                  'inline-flex items-center gap-2 rounded-md border px-3 py-1.5 font-mono-data text-xs',
                  result.ok
                    ? 'border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] text-[var(--verdict-correct)]'
                    : 'border-[var(--verdict-wrong-border)] bg-[var(--verdict-wrong-tint)] text-[var(--verdict-wrong)]',
                )}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                最近测试（{result.at}）：
                {result.ok ? `连通正常 · ${result.durationMs} ms` : '连通失败'}
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-default)] pt-4 md:w-44 md:flex-col md:items-stretch md:border-l md:border-t-0 md:pl-5 md:pt-0">
            <Button
              size="sm"
              variant="secondary"
              loading={testingId === p.id}
              onClick={() => testProviderMutation.mutate(p.id)}
              className="whitespace-nowrap md:w-full"
            >
              <PlugZap className="h-3.5 w-3.5 shrink-0" />
              连通测试
            </Button>
            {!isDefault && (isMine || p.shared) && (
              <Button
                size="sm"
                variant="primary"
                disabled={updatePrefsMutation.isPending}
                onClick={() => updatePrefsMutation.mutate({ providerId: p.id })}
                className="whitespace-nowrap md:w-full"
              >
                设为默认
              </Button>
            )}
            {canManage && (
              <div className="flex items-center gap-1.5 md:grid md:grid-cols-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => openEditProvider(p)}
                  className="whitespace-nowrap px-2 md:w-full"
                >
                  <Edit3 className="h-3.5 w-3.5 shrink-0" />
                  编辑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="whitespace-nowrap px-2 text-[var(--verdict-wrong)] md:w-full"
                  onClick={() => setDeletingProvider(p)}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  删除
                </Button>
              </div>
            )}
          </div>
        </div>
      </Card>
    );
  };

  const renderMultiProviderCard = (p: Provider) => {
    const isDefault = me?.prefs.providerId === p.id;
    const isMine = !me || p.ownerId === me.id;
    const canManage = isMine || me?.role === 'admin';
    const result = testResults[p.id];

    return (
      <Card
        key={p.id}
        className={cn(
          'flex flex-col justify-between gap-4 p-5',
          isDefault && 'border-[var(--border-strong)]',
        )}
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="font-display text-[15px] font-semibold text-[var(--ink-primary)]">
                {p.name}
              </h3>
              {renderProviderBadges(p, isDefault, isMine)}
            </div>
            <p className="font-mono-data text-xs text-[var(--ink-secondary)]">
              {p.model} · {p.api}
            </p>
          </div>

          <div className="space-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2.5 font-mono-data text-[11px] text-[var(--ink-muted)]">
            <p className="truncate" title={p.baseUrl}>
              服务地址：{p.baseUrl}
            </p>
            <p>
              单价（$/1M Token）：输入 ${p.inputCost} / 输出 ${p.outputCost}
            </p>
            {p.embeddingModel && <p className="truncate">向量模型：{p.embeddingModel}</p>}
          </div>

          {result && (
            <p
              className={cn(
                'font-mono-data text-[11px]',
                result.ok ? 'text-[var(--verdict-correct)]' : 'text-[var(--verdict-wrong)]',
              )}
            >
              最近测试（{result.at}）：
              {result.ok ? `连通正常 · ${result.durationMs} ms` : '连通失败'}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-3">
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              loading={testingId === p.id}
              onClick={() => testProviderMutation.mutate(p.id)}
            >
              <PlugZap className="h-3.5 w-3.5" />
              连通测试
            </Button>
            {!isDefault && (isMine || p.shared) && (
              <Button
                size="sm"
                variant="ghost"
                disabled={updatePrefsMutation.isPending}
                onClick={() => updatePrefsMutation.mutate({ providerId: p.id })}
              >
                设为默认
              </Button>
            )}
          </div>
          {canManage && (
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => openEditProvider(p)}>
                <Edit3 className="h-3.5 w-3.5" />
                编辑
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-[var(--verdict-wrong)]"
                onClick={() => setDeletingProvider(p)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除
              </Button>
            </div>
          )}
        </div>
      </Card>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-4 lg:px-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-xl font-semibold text-[var(--ink-primary)]">模型与设置</h1>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              管理 AI 引擎、批改偏好、Prompt 口径模板与账户安全
            </p>
          </div>
          {!isDesktopLayout && (
            <SegmentedControl
              aria-label="设置分区切换"
              size="sm"
              value={activeSection}
              onValueChange={setActiveSection}
              options={SETTINGS_SECTIONS.map((sec) => ({
                value: sec.id,
                label: sec.shortLabel,
              }))}
            />
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {isDesktopLayout && (
          <aside
            aria-label="设置分区导航"
            className="flex w-52 shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-subtle)]/75 px-3 py-5"
          >
            <nav className="space-y-1">
              {SETTINGS_SECTIONS.map((sec) => {
                const Icon = sec.icon;
                const active = activeSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setActiveSection(sec.id)}
                    className={cn(
                      'relative z-10 flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/35 cursor-pointer',
                      active
                        ? 'text-[var(--ink-primary)]'
                        : 'text-[var(--ink-secondary)] hover:bg-black/[0.035] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId={`tiji-settings-nav-${navGroupId}`}
                        transition={TRANSITION_SNAPPY}
                        className="absolute inset-0 -z-10 rounded-lg bg-[var(--bg-surface)] shadow-2xs ring-1 ring-[var(--border-default)] before:absolute before:inset-y-2 before:left-0 before:w-[2.5px] before:rounded-r before:bg-[var(--brand)]"
                      />
                    )}
                    <Icon
                      className={cn(
                        'mt-0.5 h-4 w-4 shrink-0',
                        active ? 'text-[var(--brand)]' : 'text-[var(--ink-muted)]',
                      )}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[13px] font-medium leading-tight">{sec.label}</span>
                        {sec.id === 'models' && providers.length > 0 && (
                          <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-data text-[10px] text-[var(--ink-muted)] ring-1 ring-[var(--border-default)]/80">
                            {providers.length}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-[var(--ink-muted)]">
                        {sec.subtitle}
                      </span>
                    </span>
                  </button>
                );
              })}
            </nav>
          </aside>
        )}

        <div className="min-w-0 flex-1 overflow-y-auto px-6 py-6 lg:px-8">
          <div className="mx-auto w-full max-w-4xl">
            <motion.div
              key={activeSection}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={TRANSITION_SNAPPY}
              className="space-y-6"
            >
              {/* 分区 A：AI 引擎 */}
              {activeSection === 'models' && (
                <>
                  <section className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                          AI 引擎
                        </h2>
                        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                          配置主流大模型服务地址与密钥（API 密钥加密保存，不会明文回传）
                        </p>
                      </div>
                      <Button variant="primary" onClick={openCreateProvider}>
                        <Plus className="h-4 w-4" />
                        接入 AI 引擎
                      </Button>
                    </div>

                    {providersQuery.isLoading ? (
                      <Card className="flex items-center justify-center py-14 text-xs text-[var(--ink-muted)]">
                        <Spinner className="mr-2" />
                        正在加载 AI 引擎配置…
                      </Card>
                    ) : providersQuery.isError ? (
                      <EmptyState
                        icon={<Cpu className="h-6 w-6 text-[var(--verdict-wrong)]" />}
                        title="加载 AI 引擎失败"
                        description={(providersQuery.error as Error).message}
                        action={
                          <Button variant="secondary" onClick={() => void providersQuery.refetch()}>
                            重试
                          </Button>
                        }
                      />
                    ) : providers.length === 0 ? (
                      <EmptyState
                        icon={<Cpu className="h-6 w-6" />}
                        title="尚未配置 AI 引擎"
                        description="接入任意支持视觉理解的大模型引擎即可开始整卷阅卷与试卷提取，内置主流服务商快捷预设。"
                        action={
                          <Button variant="primary" onClick={openCreateProvider}>
                            <Plus className="h-4 w-4" />
                            接入首个 AI 引擎
                          </Button>
                        }
                      />
                    ) : isSingleProvider ? (
                      renderSingleProviderCard(providers[0])
                    ) : (
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        {providers.map((p) => renderMultiProviderCard(p))}
                      </div>
                    )}
                  </section>

                  {/* 按场景分配模型（单引擎时默认收起为清爽摘要，多引擎或已显式分流时自动展开） */}
                  <section>
                    {!routingExpanded ? (
                      <Card className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]">
                            <GitBranch className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <h2 className="text-sm font-semibold text-[var(--ink-primary)]">
                              按场景分配模型
                            </h2>
                            <p className="mt-0.5 text-xs leading-relaxed text-[var(--ink-muted)]">
                              当前默认引擎将自动用于整卷阅卷、试卷提取与辅助工具；接入多个引擎后，可按场景分别指定更快或更强的模型
                            </p>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-expanded={false}
                          onClick={() => setRoutingManuallyToggled(true)}
                        >
                          查看分流项
                          <ChevronDown className="h-3.5 w-3.5" />
                        </Button>
                      </Card>
                    ) : (
                      <Card className="p-5 space-y-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--ink-primary)]">
                              <GitBranch className="h-4 w-4 text-[var(--ink-secondary)]" />
                              按场景分配模型
                            </h2>
                            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                              可为整卷批改选用更强模型，为试卷提取或日常辅助选用更快更省的模型；留空自动沿用默认批改模型
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-expanded={true}
                            onClick={() => setRoutingManuallyToggled(false)}
                          >
                            收起
                            <ChevronUp className="h-3.5 w-3.5" />
                          </Button>
                        </div>

                        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                          <Field
                            label="整卷阅卷默认模型"
                            hint="负责整卷与单题批改，建议选用识图与推导最稳的模型"
                          >
                            <Select
                              aria-label="整卷阅卷默认模型"
                              value={me?.prefs.providerId ?? ''}
                              onChange={(e) => updatePrefsMutation.mutate({ providerId: e.target.value || null })}
                              disabled={updatePrefsMutation.isPending}
                            >
                              <option value="">未指定默认引擎</option>
                              {usableProviders.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}（{p.model}）
                                </option>
                              ))}
                            </Select>
                          </Field>

                          <Field
                            label="试卷提取默认模型"
                            hint="负责将原卷照片还原为电子题干、公式与配图，留空沿用阅卷默认模型"
                          >
                            <Select
                              aria-label="试卷提取默认模型"
                              value={me?.prefs.paperProviderId ?? ''}
                              onChange={(e) =>
                                updatePrefsMutation.mutate({ paperProviderId: e.target.value || null })
                              }
                              disabled={updatePrefsMutation.isPending}
                            >
                              <option value="">沿用阅卷默认模型</option>
                              {usableProviders.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}（{p.model}）
                                </option>
                              ))}
                            </Select>
                          </Field>

                          <Field
                            label="复核挑刺模型"
                            hint="高分题与存疑题自动复核时调用，可选用另一家模型交叉把关"
                          >
                            <Select
                              aria-label="复核挑刺模型"
                              value={me?.prefs.recheckProviderId ?? ''}
                              onChange={(e) =>
                                updatePrefsMutation.mutate({ recheckProviderId: e.target.value || null })
                              }
                              disabled={updatePrefsMutation.isPending}
                            >
                              <option value="">沿用主阅卷模型（反向核验视角）</option>
                              {usableProviders.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}（{p.model}）
                                </option>
                              ))}
                            </Select>
                          </Field>

                          <Field
                            label="辅助工具模型"
                            hint="用于排页序、考情讲评与变式题生成，可选用响应更快的模型"
                          >
                            <Select
                              aria-label="辅助工具模型"
                              value={me?.prefs.helperProviderId ?? ''}
                              onChange={(e) =>
                                updatePrefsMutation.mutate({ helperProviderId: e.target.value || null })
                              }
                              disabled={updatePrefsMutation.isPending}
                            >
                              <option value="">沿用阅卷默认模型</option>
                              {usableProviders.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}（{p.model}）
                                </option>
                              ))}
                            </Select>
                          </Field>
                        </div>
                      </Card>
                    )}
                  </section>
                </>
              )}

              {/* 分区 B：批改与提取偏好 */}
              {activeSection === 'grading' && (
                <>
                  {/* 1. 场景化批改策略预设三选一卡片 */}
                  <Card className="p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                          批改策略预设
                        </h2>
                        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                          按日常作业或正式考试一键切换推荐配置，下方三项精细开关将同步更新
                        </p>
                      </div>
                      {activeGradingPresetId === null && (
                        <Badge tone="neutral">当前为自定义组合</Badge>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      {GRADING_PRESETS.map((preset) => {
                        const Icon = preset.icon;
                        const selected = activeGradingPresetId === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-pressed={selected}
                            disabled={updatePrefsMutation.isPending}
                            onClick={() => updatePrefsMutation.mutate(preset.patch)}
                            className={cn(
                              'flex flex-col justify-between gap-3 rounded-[10px] border p-4 text-left transition-[border-color,background-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]/40 disabled:opacity-60 cursor-pointer',
                              selected
                                ? 'border-[var(--ink-primary)] bg-[var(--bg-subtle)] ring-1 ring-[var(--ink-primary)]/15'
                                : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]/55',
                            )}
                          >
                            <div className="space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-2">
                                  <span
                                    className={cn(
                                      'flex h-7 w-7 items-center justify-center rounded-md border',
                                      selected
                                        ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand)]'
                                        : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
                                    )}
                                  >
                                    <Icon className="h-3.5 w-3.5" />
                                  </span>
                                  <span className="font-display text-sm font-semibold text-[var(--ink-primary)]">
                                    {preset.title}
                                  </span>
                                </span>
                                {selected ? (
                                  <span
                                    aria-label="已选中"
                                    className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--brand)] text-white"
                                  >
                                    <Check className="h-3 w-3 stroke-[2.8]" />
                                  </span>
                                ) : (
                                  <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ink-muted)]">
                                    {preset.tag}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                                {preset.description}
                              </p>
                            </div>
                            <p className="border-t border-[var(--border-default)] pt-2.5 text-[11px] text-[var(--ink-muted)]">
                              {preset.summary}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </Card>

                  {/* 2. 精细项调节 */}
                  <Card className="p-5 space-y-4">
                    <div>
                      <h2 className="text-sm font-semibold text-[var(--ink-primary)]">精细项调节</h2>
                      <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                        可单独开启或关闭以下任意一项，新建阅卷任务与快速整卷直批时自动作为默认勾选
                      </p>
                    </div>

                    <div className="divide-y divide-[var(--border-default)] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]">
                      <label className="flex items-start justify-between gap-4 px-4 py-3.5 cursor-pointer select-none hover:bg-[var(--bg-subtle)]/50 transition-colors">
                        <span className="space-y-0.5">
                          <span
                            id="prefs-high-res-label"
                            className="block text-[13px] font-medium text-[var(--ink-primary)]"
                          >
                            高清读图（2400px，适合复杂手写与几何图）
                          </span>
                          <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                            看清连笔手写、小字批注与几何辅助线，每次读取 4 页，批改耗时会略有增加
                          </span>
                        </span>
                        <Switch
                          aria-labelledby="prefs-high-res-label"
                          checked={currentHighRes}
                          disabled={updatePrefsMutation.isPending}
                          onCheckedChange={(v) => updatePrefsMutation.mutate({ defaultHighRes: Boolean(v) })}
                          className="mt-0.5"
                        />
                      </label>

                      <label className="flex items-start justify-between gap-4 px-4 py-3.5 cursor-pointer select-none hover:bg-[var(--bg-subtle)]/50 transition-colors">
                        <span className="space-y-0.5">
                          <span
                            id="prefs-solve-label"
                            className="block text-[13px] font-medium text-[var(--ink-primary)]"
                          >
                            无参考答案时先独立解题再统一评分
                          </span>
                          <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                            未上传参考答案时，先独立求解并生成统一采分点，避免不同答卷评分尺度前后漂移
                          </span>
                        </span>
                        <Switch
                          aria-labelledby="prefs-solve-label"
                          checked={currentSolveBeforeGrade}
                          disabled={updatePrefsMutation.isPending}
                          onCheckedChange={(v) =>
                            updatePrefsMutation.mutate({ defaultSolveBeforeGrade: Boolean(v) })
                          }
                          className="mt-0.5"
                        />
                      </label>

                      <label className="flex items-start justify-between gap-4 px-4 py-3.5 cursor-pointer select-none hover:bg-[var(--bg-subtle)]/50 transition-colors">
                        <span className="space-y-0.5">
                          <span
                            id="prefs-recheck-label"
                            className="block text-[13px] font-medium text-[var(--ink-primary)]"
                          >
                            自动复核高分解答题与存疑题
                          </span>
                          <span className="block text-xs leading-relaxed text-[var(--ink-muted)]">
                            对 6 分及以上解答题与批改存疑题进行二次核查，减少漏判与误判，会额外增加一次模型调用
                          </span>
                        </span>
                        <Switch
                          aria-labelledby="prefs-recheck-label"
                          checked={currentRecheckSmart}
                          disabled={updatePrefsMutation.isPending}
                          onCheckedChange={(v) =>
                            updatePrefsMutation.mutate({ defaultRecheckMode: v ? 'smart' : 'off' })
                          }
                          className="mt-0.5"
                        />
                      </label>
                    </div>
                  </Card>

                  {/* 3. 默认口径模板 */}
                  <Card className="p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-[var(--ink-primary)]">默认口径模板</h2>
                        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                          新建阅卷任务、快速整卷直批与提取新试卷时将自动预选以下默认模板
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setActiveSection('prompts')}
                      >
                        管理模板库
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>

                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <Field label="默认批改口径">
                        <Select
                          aria-label="默认批改口径"
                          value={effectiveGradePromptId}
                          options={gradePromptOptions}
                          onValueChange={(val) =>
                            updatePrefsMutation.mutate({ defaultGradePromptId: val || null })
                          }
                          disabled={updatePrefsMutation.isPending}
                        />
                      </Field>
                      <Field label="默认试卷提取口径">
                        <Select
                          aria-label="默认试卷提取口径"
                          value={effectiveExtractPromptId}
                          options={extractPromptOptions}
                          onValueChange={(val) =>
                            updatePrefsMutation.mutate({ defaultExtractPromptId: val || null })
                          }
                          disabled={updatePrefsMutation.isPending}
                        />
                      </Field>
                    </div>

                    {promptTemplatesQuery.isError && (
                      <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--verdict-wrong)]/30 bg-[var(--verdict-wrong-bg)] px-3 py-2 text-[11px] text-[var(--verdict-wrong)]">
                        <span>自定义模板列表加载失败，已保留当前默认配置占位，请重试加载完整列表。</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void promptTemplatesQuery.refetch()}
                          className="h-6 px-2 text-[11px]"
                        >
                          重试
                        </Button>
                      </div>
                    )}
                  </Card>
                </>
              )}

              {/* 分区 C：Prompt 模板库 */}
              {activeSection === 'prompts' && (
                <PromptTemplatesSection
                  me={me}
                  onSetDefault={handleSetDefaultPrompt}
                  prefsPending={updatePrefsMutation.isPending}
                />
              )}

              {/* 分区 D：检索与账号安全 */}
              {activeSection === 'advanced' && (
                <>
                  {/* 卡片 1：题库与错题检索设置 */}
                  <Card className="p-5 space-y-4">
                    <div>
                      <h2 className="flex items-center gap-2 font-display text-base font-semibold text-[var(--ink-primary)]">
                        <Search className="h-4 w-4 text-[var(--ink-secondary)]" />
                        题库与错题检索设置
                      </h2>
                      <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                        控制错题查重与题库搜索的匹配方式，默认免配置即可获得准确结果
                      </p>
                    </div>

                    <div
                      data-slot="local-embedding-banner"
                      className="flex items-start gap-2.5 rounded-lg border border-[var(--verdict-correct-border)] bg-[var(--verdict-correct-tint)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--verdict-correct)]"
                    >
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        未配置外部向量模型时，系统会自动静默使用内置本地语义模型（免费、免配置、零额外内存），直接支持搜题与查重；如需更高语义精度，可接入免费模力方舟 / 硅基流动 BGE-M3 或阿里云百炼向量模型。
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <Field label="检索匹配方式">
                        <Select
                          aria-label="检索匹配方式"
                          value={me?.prefs.embeddingMode ?? 'auto'}
                          onChange={(e) =>
                            updatePrefsMutation.mutate({
                              embeddingMode: e.target.value as 'auto' | 'local' | 'provider' | 'rerank' | 'off',
                            })
                          }
                          disabled={updatePrefsMutation.isPending}
                        >
                          {(
                            Object.entries(EMBEDDING_MODE_LABELS) as Array<
                              ['auto' | 'local' | 'provider' | 'rerank' | 'off', string]
                            >
                          ).map(([k, lbl]) => (
                            <option key={k} value={k}>
                              {lbl}
                            </option>
                          ))}
                        </Select>
                      </Field>

                      <Field label="外接向量模型通道（可选）">
                        <Select
                          aria-label="外接向量模型通道"
                          value={me?.prefs.embeddingProviderId ?? ''}
                          onChange={(e) =>
                            updatePrefsMutation.mutate({ embeddingProviderId: e.target.value || null })
                          }
                          disabled={updatePrefsMutation.isPending}
                        >
                          <option value="">不单独指定（自动使用内置语义检索）</option>
                          {usableProviders
                            .filter((p) => Boolean(p.embeddingModel))
                            .map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} · {p.embeddingModel}
                              </option>
                            ))}
                        </Select>
                      </Field>
                    </div>

                    <p className="border-t border-[var(--border-default)] pt-3 text-[11px] leading-relaxed text-[var(--ink-muted)]">
                      技术说明：默认免配置模式结合 PostgreSQL pg_trgm 中文模糊匹配与本地 1536 维语义投影；如已在 AI 引擎中填写 Embedding 模型，也可在此指定独立外部向量通道。
                    </p>
                  </Card>

                  {/* 卡片 2：修改登录密码（账户安全） */}
                  <Card className="p-5 space-y-4">
                    <div>
                      <h2 className="flex items-center gap-2 font-display text-base font-semibold text-[var(--ink-primary)]">
                        <KeyRound className="h-4 w-4 text-[var(--ink-secondary)]" />
                        修改登录密码
                      </h2>
                      <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                        修改成功后当前浏览器保持登录，其他设备上的旧会话将立即失效（新密码至少 12 位）
                      </p>
                    </div>

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const nextErrors: Partial<
                          Record<'oldPassword' | 'nextPassword' | 'confirmPassword', string>
                        > = {};
                        if (!oldPassword) {
                          nextErrors.oldPassword = '请输入当前原密码';
                        }
                        if (nextSelfPassword.length < 12) {
                          nextErrors.nextPassword = '新密码长度至少需要 12 位';
                        }
                        if (nextSelfPassword !== confirmSelfPassword) {
                          nextErrors.confirmPassword = '两次输入的新密码不一致';
                        }
                        setPasswordFieldErrors(nextErrors);
                        if (nextErrors.oldPassword) {
                          push(nextErrors.oldPassword, 'error');
                          return;
                        }
                        if (nextErrors.nextPassword) {
                          push(nextErrors.nextPassword, 'error');
                          return;
                        }
                        if (nextErrors.confirmPassword) {
                          push(nextErrors.confirmPassword, 'error');
                          return;
                        }
                        changePasswordMutation.mutate();
                      }}
                      className="space-y-4"
                    >
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                        <Field
                          id="self-old-password"
                          label="原密码"
                          required
                          error={passwordFieldErrors.oldPassword}
                        >
                          <Input
                            type="password"
                            autoComplete="current-password"
                            value={oldPassword}
                            onChange={(e) => {
                              setOldPassword(e.target.value);
                              if (passwordFieldErrors.oldPassword) {
                                setPasswordFieldErrors((prev) => ({ ...prev, oldPassword: undefined }));
                              }
                            }}
                            placeholder="当前登录密码"
                          />
                        </Field>
                        <Field
                          id="self-new-password"
                          label="新密码（至少 12 位）"
                          required
                          error={passwordFieldErrors.nextPassword}
                        >
                          <Input
                            type="password"
                            autoComplete="new-password"
                            value={nextSelfPassword}
                            onChange={(e) => {
                              setNextSelfPassword(e.target.value);
                              if (passwordFieldErrors.nextPassword) {
                                setPasswordFieldErrors((prev) => ({ ...prev, nextPassword: undefined }));
                              }
                            }}
                            placeholder="至少 12 位"
                          />
                        </Field>
                        <Field
                          id="self-confirm-password"
                          label="确认新密码"
                          required
                          error={
                            passwordFieldErrors.confirmPassword ??
                            (confirmSelfPassword && nextSelfPassword !== confirmSelfPassword
                              ? '两次输入的新密码不一致'
                              : undefined)
                          }
                        >
                          <Input
                            type="password"
                            autoComplete="new-password"
                            value={confirmSelfPassword}
                            onChange={(e) => {
                              setConfirmSelfPassword(e.target.value);
                              if (passwordFieldErrors.confirmPassword) {
                                setPasswordFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                              }
                            }}
                            placeholder="再次输入新密码"
                          />
                        </Field>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3">
                        <p className="text-[11px] text-[var(--ink-muted)]">
                          建议使用字母、数字与符号组合，长度不少于 12 位
                        </p>
                        <Button type="submit" variant="primary" loading={changePasswordMutation.isPending}>
                          <KeyRound className="h-3.5 w-3.5" />
                          更新我的密码
                        </Button>
                      </div>
                    </form>
                  </Card>
                </>
              )}
            </motion.div>
          </div>
        </div>
      </div>

      <ModalDialog
        open={providerModalOpen}
        preventClose={saveProviderMutation.isPending}
        onOpenChange={(open) => {
          if (open) setProviderModalOpen(true);
          else closeProviderDialog();
        }}
        title={editingProvider ? `编辑引擎 · ${editingProvider.name}` : '接入 AI 引擎'}
        description="支持主流服务商快捷预设与 OpenAI / Anthropic / Google 四大协议；即使不填 Embedding 模型也可使用内置本地语义检索。"
        widthClass="max-w-xl"
        footer={
          <DialogActionBar error={providerFormError}>
            <Button variant="secondary" disabled={saveProviderMutation.isPending} onClick={closeProviderDialog}>
              取消
            </Button>
            <Button
              type="submit"
              form="provider-settings-form"
              variant="primary"
              loading={saveProviderMutation.isPending}
            >
              {editingProvider ? '保存修改' : '接入引擎'}
            </Button>
          </DialogActionBar>
        }
      >
        <form
          id="provider-settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveProviderPendingRef.current) return;
            const errors: typeof providerFieldErrors = {};
            if (!form.name.trim()) errors.name = '请填写引擎显示名称';
            if (!form.baseUrl.trim()) errors.baseUrl = '请填写 Base URL';
            if (!form.model.trim()) errors.model = '请填写主模型 ID';
            if (!editingProvider && !form.apiKey.trim()) errors.apiKey = '新增引擎时 API Key 为必填项';
            setProviderFieldErrors(errors);
            setProviderFormError(undefined);
            const firstField = (['name', 'baseUrl', 'model', 'apiKey'] as const).find((field) => errors[field]);
            if (firstField) {
              const ids = {
                name: 'provider-name',
                baseUrl: 'provider-base-url',
                model: 'provider-model',
                apiKey: 'provider-api-key',
              } as const;
              window.setTimeout(() => document.getElementById(ids[firstField])?.focus(), 0);
              return;
            }
            saveProviderPendingRef.current = true;
            saveProviderMutation.mutate();
          }}
          className="space-y-3"
        >
          {!editingProvider && (
            <div className="space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
              <p className="text-[11px] font-medium text-[var(--ink-secondary)]">
                一键填充主流服务商预设（填入后仅需粘贴 API Key）：
              </p>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.filter((preset) => preset.id !== 'ollama' || me?.role === 'admin').map((preset) => {
                  const active = selectedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedPresetId(preset.id);
                        setForm((prev) => ({
                          ...prev,
                          name: nameManuallyEdited ? prev.name : preset.label,
                          api: preset.api,
                          baseUrl: preset.baseUrl,
                          model: preset.modelHint,
                          thinking: preset.thinking,
                          embeddingModel: preset.embeddingHint ?? '',
                        }));
                        // 预设已补齐名称、URL 与主模型；清除这些字段的旧错误，保留 API Key 提示。
                        clearProviderFieldError('name');
                        clearProviderFieldError('baseUrl');
                        clearProviderFieldError('model');
                      }}
                      className={`inline-flex min-h-8 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                        active
                          ? 'border-[var(--brand)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      {active && <Check className="h-3 w-3" />}
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field id="provider-name" label="显示名称" required error={providerFieldErrors.name}>
              <Input
                value={form.name}
                onChange={(e) => {
                  setNameManuallyEdited(Boolean(e.target.value.trim()));
                  setForm({ ...form, name: e.target.value });
                  clearProviderFieldError('name');
                }}
                placeholder="如：主阅卷模型"
              />
            </Field>
            <Field label="协议类型">
              <Select
                aria-label="协议类型"
                value={form.api}
                onChange={(e) => setForm({ ...form, api: e.target.value as Provider['api'] })}
              >
                <option value="openai-completions">OpenAI Chat Completions</option>
                <option value="openai-responses">OpenAI Responses</option>
                <option value="anthropic-messages">Anthropic Messages</option>
                <option value="google-generative-ai">Google Generative AI</option>
              </Select>
            </Field>
          </div>

          <Field id="provider-base-url" label="Base URL" required error={providerFieldErrors.baseUrl}>
            <Input
              value={form.baseUrl}
              onChange={(e) => {
                setForm({ ...form, baseUrl: e.target.value });
                clearProviderFieldError('baseUrl');
              }}
              placeholder="https://api.openai.com/v1"
              className="font-mono-data"
            />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field id="provider-model" label="主模型 ID" required error={providerFieldErrors.model}>
              <Input
                value={form.model}
                onChange={(e) => {
                  setForm({ ...form, model: e.target.value });
                  clearProviderFieldError('model');
                }}
                placeholder="gpt-5 / claude-sonnet-4-6 / gemini-2.5-pro"
                className="font-mono-data"
              />
            </Field>
            <Field label="推理强度（Thinking / Effort）">
              <Select
                aria-label="推理强度"
                value={form.thinking}
                onChange={(e) => setForm({ ...form, thinking: e.target.value as Provider['thinking'] })}
              >
                {(Object.keys(THINKING_LABELS) as Provider['thinking'][]).map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {THINKING_LABELS[lvl]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div>
            <label className="mb-1 block text-xs text-[var(--ink-secondary)]">
              Embedding 模型（可选，留空可清除；用于题库与错题向量检索）
            </label>
            <Input
              value={form.embeddingModel}
              onChange={(e) => setForm({ ...form, embeddingModel: e.target.value })}
              placeholder="text-embedding-3-small"
              className="font-mono-data"
            />
          </div>

          <Field
            id="provider-api-key"
            label={`API Key${editingProvider ? '（留空保留原密钥）' : ''}`}
            required={!editingProvider}
            error={providerFieldErrors.apiKey}
          >
            <div className="relative">
              <Input
                type={showApiKey ? 'text' : 'password'}
                autoComplete="new-password"
                value={form.apiKey}
                onChange={(e) => {
                  setForm({ ...form, apiKey: e.target.value });
                  clearProviderFieldError('apiKey');
                }}
                placeholder={editingProvider ? '已加密存储，如需轮换请输入新密钥' : 'sk-...'}
                className="pr-9 font-mono-data"
              />
              <button
                type="button"
                aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => setShowApiKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {showApiKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">输入单价（$/1M Token）</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.inputCost}
                onChange={(e) => setForm({ ...form, inputCost: e.target.value })}
                className="font-mono-data text-right"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--ink-secondary)]">输出单价（$/1M Token）</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.outputCost}
                onChange={(e) => setForm({ ...form, outputCost: e.target.value })}
                className="font-mono-data text-right"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer select-none">
            <Checkbox
              checked={form.shared}
              onCheckedChange={(v) => setForm({ ...form, shared: Boolean(v) })}
            />
            <span>允许全校其他教师共享此引擎（他人仅可调用，无法查看密钥）</span>
          </label>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(deletingProvider)}
        onOpenChange={(v) => {
          if (!v && (deleteProviderMutation.isPending || deleteProviderLock.locked)) return;
          if (!v) {
            setDeletingProvider(null);
            setDeleteProviderError(undefined);
          }
        }}
        title={`确认删除 AI 引擎「${deletingProvider?.name ?? ''}」？`}
        description="删除后无法恢复；引用此引擎的任务需切换其他引擎。"
        confirmLabel="确认删除"
        loading={deleteProviderMutation.isPending || deleteProviderLock.locked}
        error={deleteProviderError}
        onConfirm={() => {
          if (!deletingProvider) return;
          setDeleteProviderError(undefined);
          deleteProviderLock.trigger(() => deleteProviderMutation.mutate(deletingProvider.id));
        }}
      />
    </div>
  );
}
