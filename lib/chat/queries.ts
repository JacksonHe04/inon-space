import { getSupabaseServerClient } from '@/lib/supabase/server';
import type { VisitorGeo } from '@/lib/analytics/geo';
import { extractReferrerDomain } from '@/lib/analytics/hash';
import {
  rowToMessage,
  suggestedFrom,
  type ChatMessage,
  type ChatMessageRow,
  type ChatSnapshot,
} from '@/lib/chat/types';

/**
 * 按时间正序返回消息（对外永远是从旧到新）。
 *
 * 不传 limit 就返回全部 —— 界面显示整段群聊，一条都不藏。
 * 只有喂给模型的上下文需要截断，那是另一个调用方的事。
 */
export async function fetchMessages(limit?: number): Promise<ChatMessage[]> {
  const supabase = getSupabaseServerClient();

  const query = supabase
    .from('chat_messages')
    .select('*')
    .order('created_at', { ascending: false });

  const { data, error } = limit ? await query.limit(limit) : await query;

  if (error) throw error;

  return ((data ?? []) as ChatMessageRow[]).reverse().map(rowToMessage);
}

export async function fetchSnapshot(limit?: number): Promise<ChatSnapshot> {
  const messages = await fetchMessages(limit);
  return { messages, suggested: suggestedFrom(messages) };
}

export interface InsertMessageInput {
  role: 'visitor' | 'assistant';
  content: string;
  displayName: string;
  locationLabel: string | null;
  avatarSeed: string;
  visitorKey: string;
  suggestedQuestions?: string[];
  /** 下面三项只有访客消息会填，用来在名字下面显示「iOS 27.3 · 微信 · WiFi」 */
  visitorOs?: string;
  visitorEntry?: string;
  visitorNetwork?: string;
}

export async function insertMessage(input: InsertMessageInput): Promise<ChatMessage> {
  const supabase = getSupabaseServerClient();

  const { data, error } = await supabase
    .from('chat_messages')
    .insert({
      role: input.role,
      content: input.content,
      display_name: input.displayName,
      location_label: input.locationLabel,
      avatar_seed: input.avatarSeed,
      visitor_key: input.visitorKey,
      suggested_questions: input.suggestedQuestions ?? [],
      visitor_os: input.visitorOs ?? '',
      visitor_entry: input.visitorEntry ?? '',
      visitor_network: input.visitorNetwork ?? '',
    })
    .select('*')
    .single();

  if (error) throw error;
  return rowToMessage(data as ChatMessageRow);
}

/**
 * 单条消息的访客身份，单独一张表。
 *
 * 不塞进 chat_messages：那张表对匿名开放了 select，而且参与 realtime 广播，
 * Supabase Realtime 推的是整行 —— 加 ip 列等于把每个访客的 IP 推给所有在场的人。
 * RLS 只能按行过滤，拦不住列。
 */
export interface VisitorMetaInput {
  messageId: string;
  ipHash: string;
  ip: string | null;
  userAgent: string;
  sessionId: string;
  geo: VisitorGeo;
}

export async function insertVisitorMeta(input: VisitorMetaInput): Promise<void> {
  const supabase = getSupabaseServerClient();

  const { error } = await supabase.from('chat_visitor_meta').insert({
    message_id: input.messageId,
    ip_hash: input.ipHash,
    ip: input.ip,
    country: input.geo.country,
    region: input.geo.region,
    city: input.geo.city,
    geo_lat: input.geo.latitude,
    geo_lon: input.geo.longitude,
    session_id: input.sessionId.slice(0, 64),
    user_agent: input.userAgent.slice(0, 512),
  });

  if (error) throw error;
}

/** 站内跳转不算入口，这几个域名下的 referrer 一律忽略 */
const OWN_HOSTS = new Set(['me.inon.space', 'inon.space', 'www.inon.space']);

/**
 * 这次会话是从哪儿进来的：取该会话最早那条访问记录的 referrer。
 *
 * 只在 webview 认不出入口时才查（微信/QQ 的 UA 已经能说明来源）。
 * 失败返回空串 —— 入口是装饰信息，不该挡住发言。
 */
export async function fetchSessionEntry(sessionId: string): Promise<string> {
  if (!sessionId) return '';

  const supabase = getSupabaseServerClient();
  const { data, error } = await supabase
    .from('page_view_events')
    .select('referrer, referrer_url')
    .eq('session_id', sessionId)
    .order('created_at', { ascending: true })
    .limit(1);

  if (error) return '';

  const row = (data ?? [])[0] as
    | { referrer: string | null; referrer_url: string | null }
    | undefined;
  if (!row) return '';

  const domain = extractReferrerDomain(row.referrer_url || row.referrer);
  if (!domain || OWN_HOSTS.has(domain)) return '';
  return domain;
}

/**
 * 单个访客的发言节流：同一访客在窗口内只能发一条。
 * 放在数据库而不是内存里 —— serverless 实例随时会换，内存计数器拦不住。
 */
export async function isRateLimited(
  visitorKey: string,
  windowMs: number
): Promise<boolean> {
  const supabase = getSupabaseServerClient();
  const since = new Date(Date.now() - windowMs).toISOString();

  const { data, error } = await supabase
    .from('chat_messages')
    .select('id')
    .eq('visitor_key', visitorKey)
    .eq('role', 'visitor')
    .gte('created_at', since)
    .limit(1);

  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

/**
 * 全站节流：窗口内所有人的发言加起来不能超过 limit 条。
 *
 * 为什么单靠访客冷却不够：访客标识是 IP 的加盐哈希，换个 IP 就是一个新「访客」，
 * 冷却形同虚设。而每条发言都要打一次付费模型，被刷就是直接烧订阅额度。
 * 这条兜住的是「很多个不同访客同时说」的极端情况。
 */
export async function isGloballyRateLimited(windowMs: number, limit: number): Promise<boolean> {
  const supabase = getSupabaseServerClient();
  const since = new Date(Date.now() - windowMs).toISOString();

  const { count, error } = await supabase
    .from('chat_messages')
    .select('id', { count: 'exact', head: true })
    .eq('role', 'visitor')
    .gte('created_at', since);

  if (error) throw error;
  return (count ?? 0) >= limit;
}
