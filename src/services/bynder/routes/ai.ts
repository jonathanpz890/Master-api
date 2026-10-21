import express from 'express';
import { generateNoteText, generateNoteImage, generateListFromPrompt, generateListEntriesFromPrompt } from '../services/aiService.js';
import { runAssistant } from '../services/assistantService.js';
import { logger } from '../logger.js';
import { AssistantChat } from '../db/models/AssistantChat.model.js';

const aiRouter = express.Router();

const chatUserId = (req: express.Request) => (req.user as any)._id;

aiRouter.get('/chats', async (req, res) => {
    try {
        const chats = await AssistantChat.find({ userId: chatUserId(req) })
            .sort({ updatedAt: -1 })
            .select('_id title updatedAt messages');
        res.json({ chats: chats.map((chat: any) => ({
            _id: chat._id,
            title: chat.title,
            updatedAt: chat.updatedAt,
            messageCount: chat.messages?.length || 0,
            preview: chat.messages?.[chat.messages.length - 1]?.content || '',
        })) });
    } catch (error: any) {
        logger.error('Fetching assistant chats failed', error);
        res.status(500).json({ error: 'Could not load assistant chats' });
    }
});

aiRouter.get('/chats/:chatId', async (req, res) => {
    try {
        const chat = await AssistantChat.findOne({ _id: req.params.chatId, userId: chatUserId(req) });
        if (!chat) { res.status(404).json({ error: 'Chat not found' }); return; }
        res.json({ chat });
    } catch (error: any) {
        res.status(404).json({ error: 'Chat not found' });
    }
});

aiRouter.post('/assistant', async (req, res) => {
    try {
        const { message, conversation, context, chatId } = req.body;
        if (typeof message !== 'string' || !message.trim()) {
            res.status(400).json({ error: 'Message is required' });
            return;
        }
        const userId = chatUserId(req);
        const chat = chatId
            ? await AssistantChat.findOne({ _id: chatId, userId })
            : await AssistantChat.create({ userId, title: message.trim().slice(0, 48), messages: [] });
        if (!chat) { res.status(404).json({ error: 'Chat not found' }); return; }
        chat.messages.push({ role: 'user', content: message.trim() } as any);
        await chat.save();
        const result = await runAssistant({
            message: message.trim(),
            conversation: chat.messages.slice(-13, -1).map((item: any) => ({ role: item.role, content: item.content })),
            context,
            userId: userId.toString(),
        });
        chat.messages.push({ role: 'assistant', content: result.reply, actions: result.actions, navigation: result.navigation } as any);
        if (!chat.title || chat.title === 'New chat') chat.title = message.trim().slice(0, 48);
        await chat.save();
        res.json({ ...result, chatId: chat._id.toString(), chatTitle: chat.title });
    } catch (error: any) {
        const message = error?.message || 'Assistant request failed';
        logger.error('Bynder assistant request failed', { error: message });
        res.status(/timed out|Gemini|assistant/i.test(message) ? 502 : 500).json({ error: message });
    }
});

aiRouter.post('/generate-text', async (req, res) => {
    try {
        const { prompt } = req.body;
        const text = await generateNoteText(prompt);
        res.json({ text });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

aiRouter.post('/generate-image', async (req, res) => {
    try {
        const { prompt } = req.body;
        const imageUrl = await generateNoteImage(prompt);
        res.json({ imageUrl });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

aiRouter.post('/generate-list', async (req, res) => {
    try {
        const { prompt } = req.body;
        const listData = await generateListFromPrompt(prompt);
        res.json({ listData });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

aiRouter.post('/generate-list-items', async (req, res) => {
    try {
        const { prompt, listContext } = req.body;
        const result = await generateListEntriesFromPrompt(prompt, listContext);
        res.json(result);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

export default aiRouter;
