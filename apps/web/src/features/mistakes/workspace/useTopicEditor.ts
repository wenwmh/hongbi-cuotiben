import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Topic } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/useSubmitLock';
import { useToast } from '@/app/providers';

export function useTopicEditor() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [newTopicOpen, setNewTopicOpen] = useState(false);
  const [tTitle, setTTitle] = useState('');
  const [newTopicFieldError, setNewTopicFieldError] = useState<string>();
  const [newTopicFormError, setNewTopicFormError] = useState<string>();
  const newTopicLock = useSubmitLock();

  const [renameTopic, setRenameTopic] = useState<Topic | null>(null);
  const [renameTopicText, setRenameTopicText] = useState('');
  const [renameTopicFieldError, setRenameTopicFieldError] = useState<string>();
  const [renameTopicFormError, setRenameTopicFormError] = useState<string>();
  const renameTopicLock = useSubmitLock();

  const createTopicMutation = useMutation({
    mutationFn: (title: string) => api.createTopic(title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setNewTopicOpen(false);
      setTTitle('');
      setNewTopicFieldError(undefined);
      setNewTopicFormError(undefined);
      push('专题已创建', 'success');
    },
    onError: (err) => setNewTopicFormError((err as Error).message),
    onSettled: () => newTopicLock.release(),
  });

  const renameTopicMutation = useMutation({
    mutationFn: (vars: { id: string; title: string }) => api.updateTopic(vars.id, vars.title),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['topics'] });
      setRenameTopic(null);
      setRenameTopicText('');
      setRenameTopicFieldError(undefined);
      setRenameTopicFormError(undefined);
      push('专题名称已更新', 'success');
    },
    onError: (err) => setRenameTopicFormError((err as Error).message),
    onSettled: () => renameTopicLock.release(),
  });

  return {
    newTopicOpen, setNewTopicOpen, tTitle, setTTitle, newTopicFieldError, setNewTopicFieldError,
    newTopicFormError, setNewTopicFormError, newTopicLock, renameTopic, setRenameTopic,
    renameTopicText, setRenameTopicText, renameTopicFieldError, setRenameTopicFieldError,
    renameTopicFormError, setRenameTopicFormError, renameTopicLock, createTopicMutation,
    renameTopicMutation,
  };
}
