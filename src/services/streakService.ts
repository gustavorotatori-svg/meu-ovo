import { doc, getDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import i18n from '../lib/i18n';
import { showLocalNotification, getNotifPreferences } from './notificationService';

export interface StreakData {
  currentStreak: number;
  longestStreak: number;
  lastOrderDate: string;
  streakHistory: string[];
}

export interface MilestoneInfo {
  days: number;
  label: string;
  reward: string;
}

export interface UpdateStreakResult {
  updated: StreakData;
  milestone: MilestoneInfo | null;
}

const MILESTONES = [
  { days: 3, label: '🔥 3 dias seguidos', reward: '5% de desconto' },
  { days: 7, label: '⚡ 7 dias seguidos', reward: 'Frete grátis' },
  { days: 14, label: '💫 14 dias seguidos', reward: '10% de desconto' },
  { days: 30, label: '👑 30 dias seguidos', reward: '15% de desconto + brinde' },
];

export function getMilestones() {
  return MILESTONES.map(localizeMilestone);
}

export function getNextMilestone(currentStreak: number) {
  const m = MILESTONES.find(m => m.days > currentStreak) || null;
  return m ? localizeMilestone(m) : null;
}

function localizeMilestone(m: { days: number; label: string; reward: string }): MilestoneInfo {
  return {
    days: m.days,
    label: i18n.t(`achieve.ms${m.days}Label`, { defaultValue: m.label }),
    reward: i18n.t(`achieve.ms${m.days}Reward`, { defaultValue: m.reward }),
  };
}

export async function getStreak(userId: string): Promise<StreakData> {
  try {
    const snap = await getDoc(doc(db, 'streaks', userId));
    if (snap.exists()) return snap.data() as StreakData;
  } catch { }
  return { currentStreak: 0, longestStreak: 0, lastOrderDate: '', streakHistory: [] };
}

/**
 * @deprecated A sequencia agora e atualizada no servidor em POST /api/orders
 * (Admin SDK). O Firestore bloqueia escrita do cliente em /streaks. Esta
 * funcao apenas le o estado autoritativo e informa se o dia atual e milestone.
 */
export async function updateStreak(userId: string): Promise<UpdateStreakResult> {
  const updated = await getStreak(userId);
  const milestone = MILESTONES.find(m => m.days === updated.currentStreak) || null;
  return { updated, milestone: milestone ? localizeMilestone(milestone) : null };
}

const STREAK_REMINDER_KEY = 'meuovo_streak_reminded';

export function shouldRemindStreak(streak: StreakData): boolean {
  if (streak.currentStreak === 0) return false;
  const today = new Date().toLocaleDateString('sv-SE');
  if (streak.lastOrderDate === today) return false;
  try {
    const lastReminded = localStorage.getItem(STREAK_REMINDER_KEY);
    if (lastReminded === today) return false;
  } catch { }
  return true;
}

export function markStreakReminded(): void {
  try {
    localStorage.setItem(STREAK_REMINDER_KEY, new Date().toLocaleDateString('sv-SE'));
  } catch { }
}

export function checkStreakReminder(streak: StreakData): void {
  if (!shouldRemindStreak(streak)) return;
  const prefs = getNotifPreferences();
  if (!prefs.streak_reminder) return;
  markStreakReminded();
  showLocalNotification(
    i18n.t('achieve.streakRiskTitle', { defaultValue: '🔥 Streak em risco!' }),
    i18n.t('achieve.streakRiskBody', { defaultValue: 'Você está com {{count}} dia(s) seguidos! Faça um pedido hoje para não perder sua sequência.', count: streak.currentStreak })
  );
}
