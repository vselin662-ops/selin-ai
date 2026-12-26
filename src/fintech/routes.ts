import { Router, Request, Response } from "express";
import { logger } from "../logger";
import { activateSubscription, getSubscription, isFeatureAllowed, PLANS } from "./subscriptions";
import { createPayment } from "./payments";

export const fintechRouter = Router();

// Вспомогательная функция отправки сообщения пользователю в MAX Messenger
export async function sendMaxNotification(chatId: string | number, message: string, extra?: any): Promise<boolean> {
  const cleanId = String(chatId).replace(/^[a-z_]+/, '');
  const numericId = parseInt(cleanId, 10);
  if (isNaN(numericId) || numericId <= 0) return false;

  try {
    const { modernMaxAdapter } = await import("../../server");
    if (modernMaxAdapter) {
      await modernMaxAdapter.safeSendMessageToChat(numericId, message, extra);
      return true;
    }
  } catch (err) {
    logger.warn(`⚠️ [Fintech] Failed to send Max notification to ${cleanId}:`, err);
  }
  return false;
}

fintechRouter.post(["/api/yookassa/webhook", "/api/payments/yookassa/webhook"], async (req: Request, res: Response) => {
  try {
    const shopId = process.env.YOOKASSA_SHOP_ID;
    const secretKey = process.env.YOOKASSA_SECRET_KEY || process.env.YOOKASSA_SECRET;
    if (!shopId || !secretKey) {
      logger.warn("🚫 [YooKassa] webhook rejected: shop keys are not configured");
      return res.status(503).send("Payments are not configured");
    }

    const paymentId = req.body?.object?.id;
    if (typeof paymentId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(paymentId)) {
      return res.status(400).send("Bad request");
    }

    const check = await fetch('https://api.yookassa.ru/v3/payments/' + paymentId, {
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${shopId}:${secretKey}`).toString("base64") },
      signal: AbortSignal.timeout(10000)
    });
    if (!check.ok) {
      logger.warn('🚨 [Pay] проверка платежа не прошла');
      return res.status(502).send('Verification failed');
    }

    const payment: any = await check.json();
    const chatId = payment.metadata?.chat_id || payment.metadata?.chatId;
    if (payment.status !== 'succeeded' || !chatId) {
      return res.status(200).send('OK');
    }

    const { queryGet, queryRun } = await import("../database/sessions.db");
    const alreadyProcessed = await queryGet<any>(
      "SELECT payment_id FROM processed_payments WHERE payment_id = ?",
      [paymentId]
    );
    if (alreadyProcessed) {
      logger.info(`♻️ [YooKassa] duplicate ignored: ${paymentId}`);
      return res.status(200).send("OK");
    }

    await queryRun(
      "INSERT INTO processed_payments (payment_id, processed_at) VALUES (?, ?)",
      [paymentId, new Date().toISOString()]
    );
    activateSubscription(chatId, payment.metadata?.plan || "plan", 30);
    await sendMaxNotification(chatId, 'Оплата подтверждена! Тариф активен 30 дней.');
    return res.status(200).send("OK");
  } catch (err: any) {
    logger.error(`❌ [Fintech] Ошибка в webhook ЮKassa: ${err?.message || err}`);
    return res.status(500).send("Error");
  }
});

// GET /api/payments/status?chat_id=
fintechRouter.get("/api/payments/status", (req: Request, res: Response) => {
  const chatId = String(req.query.chat_id || req.query.chatId || "");
  if (!chatId) {
    return res.status(400).json({ error: "chat_id required" });
  }

  const sub = getSubscription(chatId);
  const allowed = isFeatureAllowed(chatId);

  return res.json({
    chat_id: chatId,
    subscription: sub,
    is_allowed: allowed,
    plans: PLANS
  });
});

/**
 * Обработчик финтех-команд для MAX и чатов
 */
export async function handleFintechCommand(
  chatId: string | number,
  text: string,
  isVoice: boolean = false
): Promise<{ handled: boolean; replyText?: string; extra?: any } | null> {
  const cleanId = String(chatId).replace(/^[a-z_]+/, '');
  const trimmed = (text || '').trim();
  const lower = trimmed.toLowerCase();

  // 1. Команда 'тарифы' / '/subscribe' / 'подписка'
  if (lower === 'тарифы' || lower === '/tariffs' || lower === '/plans' || lower === 'тариф' || lower === 'подписка' || lower === '/subscribe') {
    const replyText = '💳 Подписка Selin AI: • 199₽/мес • 1800₽/год (выгода 25%). Для подтверждения достаточно скинуть скрин оплаты сюда.';

    const extra = {
      attachments: [
        {
          type: 'inline_keyboard',
          payload: {
            buttons: [
              [
                { type: 'link', text: '💳 Поддержать — 199₽/мес', url: 'https://yoomoney.ru/to/4100119243483246' }
              ],
              [
                { type: 'link', text: '🎯 Год — 1800₽', url: 'https://yoomoney.ru/to/4100119243483246' }
              ]
            ]
          }
        }
      ]
    };

    // Если запрос из MAX messenger, пробуем отправить с кнопками
    sendMaxNotification(cleanId, replyText, extra).catch(() => {});

    return {
      handled: true,
      replyText,
      extra
    };
  }

  // 2. Callback или команда 'pay:<plan>'
  if (lower.startsWith('pay:') || lower.startsWith('pay_')) {
    const planKey = lower.replace(/^pay[:_]/, '').trim() || 'plan';
    const payRes = await createPayment(cleanId, planKey);

    if (payRes.mode === 'auto' && payRes.url) {
      const replyText = `Ссылка для оплаты тарифа "${PLANS[planKey]?.name || planKey}":\n${payRes.url}`;
      const extra = {
        attachments: [
          {
            type: 'inline_keyboard',
            payload: {
              buttons: [
                [
                  { text: 'Оплатить', url: payRes.url }
                ]
              ]
            }
          }
        ]
      };
      sendMaxNotification(cleanId, replyText, extra).catch(() => {});
      return {
        handled: true,
        replyText,
        extra
      };
    } else {
      const replyText = payRes.text || `Переведите оплату по СБП и отправьте команду "оплачено ${planKey}".`;
      return {
        handled: true,
        replyText
      };
    }
  }

  // 3. Команда 'оплачено <plan>'
  if (lower.startsWith('оплачено')) {
    return {
      handled: true,
      replyText: 'Заявка принята. После подтверждения открою доступ.'
    };
  }

  // 4. Админ-команда 'подтвердить <chat_id>'
  if (lower.startsWith('подтвердить')) {
    const adminChatId = String(process.env.ADMIN_CHAT_ID || '').trim();
    if (adminChatId && cleanId === adminChatId) {
      const targetChatId = trimmed.replace(/^подтвердить\s*/i, '').trim();
      if (targetChatId) {
        activateSubscription(targetChatId, 'plan', 30);
        await sendMaxNotification(targetChatId, 'Оплата подтверждена! Тариф активен 30 дней.');
        return {
          handled: true,
          replyText: `Подписка для ${targetChatId} активирована на 30 дней.`
        };
      } else {
        return {
          handled: true,
          replyText: 'Укажите chat_id пользователя: подтвердить <chat_id>'
        };
      }
    }
  }

  // 5. Проверка доступа для защищенных команд: 'бог благ и милость его велика' и 'что у нас сегодня'
  if (lower === 'бог благ и милость его велика' || lower.startsWith('что у нас сегодня')) {
    if (!isFeatureAllowed(cleanId)) {
      return {
        handled: true,
        replyText: 'Эта функция доступна на тарифе План победы. Напиши "тарифы".'
      };
    }
  }

  return null;
}
