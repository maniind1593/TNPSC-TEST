-- Daily Quiz Admin subject-wise generation metadata
-- Run after daily_quiz_v1.sql. Existing two-player tables are not changed.
alter table public.daily_quiz_questions
  add column if not exists subject text not null default 'General Studies',
  add column if not exists source_type text not null default 'ai_syllabus',
  add column if not exists is_approved boolean not null default true;
create index if not exists daily_quiz_questions_subject_pool_idx
  on public.daily_quiz_questions(exam,language,subject)
  where reserved_set_id is null and is_approved=true;
