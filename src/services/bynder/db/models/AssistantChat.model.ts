import mongoose from 'mongoose-bynder';

const AssistantMessageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, required: true },
    actions: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    navigation: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const AssistantChatSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, default: 'New chat' },
    messages: { type: [AssistantMessageSchema], default: [] },
  },
  { timestamps: true },
);

AssistantChatSchema.index({ userId: 1, updatedAt: -1 });

export const AssistantChat = mongoose.model('AssistantChat', AssistantChatSchema);
