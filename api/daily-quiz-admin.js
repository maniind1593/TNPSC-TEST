import { createHash } from "node:crypto";

const URL = process.env.SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const json = (res, status, body) => res.status(status).json(body);
const hash = (s) => createHash("sha256").update(String(s)).digest("hex");
async function rest(path, options={}) {
  const r = await fetch(URL.replace(/\/+$/,"") + "/rest/v1/" + path, {
    ...options, headers: { apikey:SERVICE, Authorization:"Bearer "+SERVICE, "Content-Type":"application/json", ...(options.headers||{}) }
  });
  const t = await r.text();
  if (!r.ok) throw new Error("Supabase "+r.status+": "+t.slice(0,300));
  return t ? JSON.parse(t) : null;
}
const providers = {
  gemini:{kind:"gemini",base:"https://generativelanguage.googleapis.com/v1beta/models/",fallback:"gemini-3.8-flash"},
  claude:{kind:"claude",base:"https://api.anthropic.com/v1/messages",fallback:"claude-haiku-5-5"},
  grok:{kind:"openai",base:"https://api.x.ai/v1",fallback:"grok-4.3"},
  deepseek:{kind:"openai",base:"https://api.deepseek.com",fallback:"deepseek-flash"},
  openai:{kind:"openai",base:"https://api.openai.com/v1",fallback:"gpt-4.1-mini"},
  groq:{kind:"openai",base:"https://api.groq.com/openai/v1",fallback:"llama-3.3-70b-versatile"},
  mistral:{kind:"openai",base:"https://api.mistral.ai/v1",fallback:"mistral-small-latest"},
  openrouter:{kind:"openai",base:"https://openrouter.ai/api/v1",fallback:"openai/gpt-4o-mini"},
  custom:{kind:"openai",base:"",fallback:""}
};
async function verifyAdmin(req) {
  const auth = String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
  const anon = req.body?.anon_key;
  if (!auth || !anon) throw new Error("Admin session missing. Please login again.");
  const u = await fetch(URL.replace(/\/+$/,"")+"/auth/v1/user",{headers:{apikey:anon,Authorization:"Bearer "+auth}});
  if (!u.ok) throw new Error("Admin session invalid. Please login again.");
  const user = await u.json();
  const rows = await rest("admin_users?select=email&email=eq."+encodeURIComponent(user.email));
  if (!rows?.length) throw new Error("This account is not listed in admin_users.");
}
async function callProvider(row, prompt) {
  const p=providers[row.provider]; if(!p) throw new Error("Unsupported provider "+row.provider);
  const model=row.model||p.fallback, key=row.api_key;
  let url, headers={"Content-Type":"application/json"}, body;
  if(p.kind==="gemini") {
    url=p.base+encodeURIComponent(model)+":generateContent";
    headers["x-goog-api-key"]=key;
    body={contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:"application/json",temperature:0.3,maxOutputTokens:7000}};
  } else if(p.kind==="claude") {
    url=p.base; headers["x-api-key"]=key; headers["anthropic-version"]="2023-06-01";
    body={model,max_tokens:7000,messages:[{role:"user",content:prompt}]};
  } else {
    url=(row.base_url||p.base).replace(/\/+$/,"")+"/chat/completions";
    headers.Authorization="Bearer "+key;
    body={model,messages:[{role:"user",content:prompt}],temperature:0.3,response_format:{type:"json_object"}};
  }
  const r=await fetch(url,{method:"POST",headers,body:JSON.stringify(body)});
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error((d.error?.message||d.message||"provider request failed")+" (HTTP "+r.status+")");
  const text=p.kind==="gemini" ? d.candidates?.[0]?.content?.parts?.map(x=>x.text||"").join("") :
    p.kind==="claude" ? d.content?.map(x=>x.text||"").join("") : d.choices?.[0]?.message?.content;
  if(!text) throw new Error("Empty AI response");
  return text;
}
function parse(raw) {
  const clean=String(raw).replace(/^\uFEFF/,"").replace(/^\s*```(?:json)?\s*/i,"").replace(/\s*```$/,"").trim();
  const data=JSON.parse(clean); return Array.isArray(data.questions)?data.questions:Array.isArray(data)?data:null;
}
const subjectSection = (s) => /aptitude|mental ability/i.test(s)?"aptitude":/tamil|english|language/i.test(s)?"language":"gs";
function promptFor(exam, language, subject, n) {
 return `TNPSC ${exam.toUpperCase()} official syllabus-aligned question setter. Generate exactly ${n} original MCQs for subject: ${subject}. Exam standard: ${exam==="group1"?"degree": "SSLC/degree as appropriate to TNPSC syllabus"}. Language paper selection: ${language}. Restrict every question to the relevant TNPSC official syllabus and its topics. Previous-year TNPSC question concepts and themes may be used as inspiration, but do not claim an exact PYQ unless verified and do not reproduce copyrighted paper text verbatim. No out-of-syllabus trivia. Provide Tamil and English question, four bilingual options, one correct index, bilingual explanation. Return JSON only: {"questions":[{"question_ta":"","question_en":"","options":[{"ta":"","en":""}],"answer_index":0,"explanation_ta":"","explanation_en":""}]}. Exactly ${n} items.`;
}
export default async function handler(req,res) {
 if(req.method!=="POST") return json(res,405,{error:"Method not allowed"});
 try {
  await verifyAdmin(req);
  const {exam,language="tamil",subjects}=req.body||{};
  if(!["group1","group2","group4"].includes(exam)||!["tamil","english"].includes(language)||(exam!=="group2"&&language!=="tamil")) return json(res,400,{error:"Invalid exam/language"});
  if(!Array.isArray(subjects)||!subjects.length) return json(res,400,{error:"Enter subject counts"});
  const clean=subjects.map(x=>({subject:String(x.subject||"").trim(),count:Number(x.count)})).filter(x=>x.count>0);
  const total=clean.reduce((n,x)=>n+x.count,0);
  if(clean.some(x=>!x.subject||!Number.isInteger(x.count)||x.count<0)||total<1||total>100) return json(res,400,{error:"Total subject question count must be between 1 and 100"});
  const keys=await rest("ai_api_keys?select=provider,api_key,model,base_url,expires_on,enabled,priority&enabled=eq.true&order=priority.asc");
  const today=new Date().toISOString().slice(0,10);
  const ready=keys.filter(k=>providers[k.provider]&&k.api_key&&(!k.expires_on||k.expires_on>=today)&&(k.model||providers[k.provider].fallback)&& (providers[k.provider].kind!=="openai"||k.base_url||providers[k.provider].base));
  if(!ready.length) throw new Error("No enabled, valid AI provider key found in Admin Panel.");
  const rows=[],used=new Set(),providerUsed=new Set();
  for(const job of clean) {
   let remaining=job.count;
   while(remaining>0) {
    const n=Math.min(5,remaining), section=subjectSection(job.subject);
    const prompt=promptFor(exam,language,job.subject,n);
    let questions=null,last="";
    for(const p of ready) {
      try { questions=parse(await callProvider(p,prompt)); if(!questions||questions.length!==n) throw new Error("AI returned "+(questions?.length||0)+"; expected "+n); providerUsed.add(p.provider); break; }
      catch(e){last=p.provider+": "+e.message;}
    }
    if(!questions) throw new Error("All configured providers failed: "+last);
    for(const q of questions) {
      if(!q.question_ta?.trim()||!q.question_en?.trim()||!Array.isArray(q.options)||q.options.length!==4||!Number.isInteger(q.answer_index)||q.answer_index<0||q.answer_index>3||q.options.some(o=>!o?.ta?.trim()||!o?.en?.trim())) throw new Error("AI returned invalid question format for "+job.subject);
      const fingerprint=hash(exam+"|"+language+"|"+q.question_ta.trim().toLowerCase().replace(/\s+/g," "));
      if(used.has(fingerprint)) continue; used.add(fingerprint);
      rows.push({exam,language,section,subject:job.subject,question_ta:q.question_ta.trim(),question_en:q.question_en.trim(),options:q.options.map(o=>({ta:o.ta.trim(),en:o.en.trim()})),answer_index:q.answer_index,explanation_ta:String(q.explanation_ta||""),explanation_en:String(q.explanation_en||""),fingerprint,source_type:"ai_syllabus",is_approved:true});
    }
    remaining-=n;
   }
  }
  if(rows.length!==total) throw new Error("Some generated questions were duplicates; retry with a different count or subject.");
  const fpList=rows.map(x=>x.fingerprint).join(",");
  const existing=await rest("daily_quiz_questions?exam=eq."+exam+"&language=eq."+language+"&fingerprint=in.("+fpList+")&select=fingerprint");
  if(existing.length) throw new Error("Some questions already exist in the question bank. Generate again; duplicates were not added.");
  await rest("daily_quiz_questions?on_conflict=exam,language,fingerprint",{method:"POST",headers:{Prefer:"resolution=ignore-duplicates,return=representation"},body:JSON.stringify(rows)});
  return json(res,200,{ok:true,generated:rows.length,total,subjects:clean,providers:[...providerUsed]});
 } catch(e) { return json(res, String(e.message).includes("Admin session")||String(e.message).includes("admin_users")?401:500,{error:e.message||"Generation failed"}); }
}
