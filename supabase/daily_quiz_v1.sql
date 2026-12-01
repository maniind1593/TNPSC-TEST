-- Daily AI Quiz V1. Separate tables; existing two-player quiz tables/functions remain untouched.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.daily_quiz_questions (
  id uuid primary key default gen_random_uuid(),
  exam text not null check (exam in ('group1','group2','group4')),
  language text not null check (language in ('tamil','english')),
  section text not null,
  question_ta text not null,
  question_en text not null,
  options jsonb not null check (jsonb_typeof(options)='array' and jsonb_array_length(options)=4),
  answer_index integer not null check (answer_index between 0 and 3),
  explanation_ta text not null,
  explanation_en text not null,
  fingerprint text not null,
  reserved_set_id uuid,
  created_at timestamptz not null default now(),
  unique(exam, language, fingerprint)
);

create table if not exists public.daily_quiz_sets (
  id uuid primary key default gen_random_uuid(),
  exam text not null check (exam in ('group1','group2','group4')),
  language text not null check (language in ('tamil','english')),
  quiz_date date not null,
  question_ids uuid[] not null,
  created_at timestamptz not null default now(),
  unique(exam, language, quiz_date),
  check (cardinality(question_ids)=40)
);

do $block$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'daily_quiz_questions_reserved_set_fk'
      and conrelid = 'public.daily_quiz_questions'::regclass
  ) then
    alter table public.daily_quiz_questions
      add constraint daily_quiz_questions_reserved_set_fk
      foreign key (reserved_set_id) references public.daily_quiz_sets(id) on delete set null;
  end if;
end $block$;

create table if not exists public.daily_quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  set_id uuid not null references public.daily_quiz_sets(id) on delete cascade,
  participant_hash text not null,
  answers jsonb not null check (jsonb_typeof(answers)='array' and jsonb_array_length(answers)=40),
  score integer not null check (score between 0 and 40),
  submitted_at timestamptz not null default now(),
  unique(set_id, participant_hash)
);

create index if not exists daily_quiz_questions_available_idx
  on public.daily_quiz_questions(exam, language, created_at)
  where reserved_set_id is null;
create index if not exists daily_quiz_attempts_set_idx on public.daily_quiz_attempts(set_id);

alter table public.daily_quiz_questions enable row level security;
alter table public.daily_quiz_sets enable row level security;
alter table public.daily_quiz_attempts enable row level security;
revoke all on public.daily_quiz_questions, public.daily_quiz_sets, public.daily_quiz_attempts from anon, authenticated;

create or replace function public.daily_quiz_claim_set(p_exam text, p_language text, p_quiz_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_set public.daily_quiz_sets%rowtype;
  v_ids uuid[] := array[]::uuid[];
  v_part uuid[];
  v_need_gs integer;
  v_need_language integer := 0;
  v_need_aptitude integer := 5;
begin
  if p_exam not in ('group1','group2','group4') or p_language not in ('tamil','english') then
    raise exception 'Invalid exam or language';
  end if;
  if p_exam <> 'group2' and p_language <> 'tamil' then
    raise exception 'Only Group II supports English language selection';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_exam || ':' || p_language || ':' || p_quiz_date::text));

  select * into v_set from public.daily_quiz_sets
   where exam=p_exam and language=p_language and quiz_date=p_quiz_date;
  if found then
    return jsonb_build_object('set_id',v_set.id,'question_ids',to_jsonb(v_set.question_ids),'existing',true);
  end if;

  if p_exam = 'group1' then
    v_need_gs := 35;
  else
    v_need_gs := 15;
    v_need_language := 20;
  end if;

  select array_agg(id) into v_part from (
    select id from public.daily_quiz_questions
    where exam=p_exam and language=p_language and section='gs' and reserved_set_id is null
    order by random() limit v_need_gs
  ) gs;
  if coalesce(cardinality(v_part),0) <> v_need_gs then raise exception 'QUESTION_POOL_LOW: gs'; end if;
  v_ids := v_ids || v_part;

  if v_need_language > 0 then
    select array_agg(id) into v_part from (
      select id from public.daily_quiz_questions
      where exam=p_exam and language=p_language and section='language' and reserved_set_id is null
      order by random() limit v_need_language
    ) lang;
    if coalesce(cardinality(v_part),0) <> v_need_language then raise exception 'QUESTION_POOL_LOW: language'; end if;
    v_ids := v_ids || v_part;
  end if;

  select array_agg(id) into v_part from (
    select id from public.daily_quiz_questions
    where exam=p_exam and language=p_language and section='aptitude' and reserved_set_id is null
    order by random() limit v_need_aptitude
  ) apt;
  if coalesce(cardinality(v_part),0) <> v_need_aptitude then raise exception 'QUESTION_POOL_LOW: aptitude'; end if;
  v_ids := v_ids || v_part;

  if coalesce(cardinality(v_ids),0) <> 40 then raise exception 'QUESTION_POOL_LOW'; end if;

  insert into public.daily_quiz_sets(exam,language,quiz_date,question_ids)
  values(p_exam,p_language,p_quiz_date,v_ids)
  returning * into v_set;

  update public.daily_quiz_questions set reserved_set_id=v_set.id
   where id = any(v_ids);

  return jsonb_build_object('set_id',v_set.id,'question_ids',to_jsonb(v_ids),'existing',false);
end;
$$;

revoke all on function public.daily_quiz_claim_set(text,text,date) from public, anon, authenticated;
grant execute on function public.daily_quiz_claim_set(text,text,date) to service_role;
