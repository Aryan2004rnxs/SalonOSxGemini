import React, { useEffect, useState, useRef } from 'react';
import { Send, Check, CheckCheck, Clock, MessageCircle } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { getConversations, getMessages, sendMessage } from '../services/whatsappService';
import type { WhatsAppConversation, WhatsAppMessage } from '../services/whatsappService';
import './whatsapp-inbox.css';

export default function WhatsAppInboxPage() {
    // No workspace needed: the bridge resolves the sending branch from the access token.
    const { user } = useAuth();
    const [conversations, setConversations] = useState<WhatsAppConversation[]>([]);
    const [activeConversation, setActiveConversation] = useState<WhatsAppConversation | null>(null);
    const [messages, setMessages] = useState<WhatsAppMessage[]>([]);
    const [newMessage, setNewMessage] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const messagesEndRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        loadConversations();

        // Subscribe to new conversations/updates
        const convSub = supabase
            .channel('public:whatsapp_conversations')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'whatsapp_conversations' }, () => {
                loadConversations();
            })
            .subscribe();

        return () => {
            supabase.removeChannel(convSub);
        };
    }, []);

    useEffect(() => {
        if (activeConversation) {
            loadMessages(activeConversation.id);

            // Subscribe to new messages in the active conversation
            const msgSub = supabase
                .channel(`public:whatsapp_messages:${activeConversation.id}`)
                .on('postgres_changes', { 
                    event: '*', 
                    schema: 'public', 
                    table: 'whatsapp_messages',
                    filter: `conversation_id=eq.${activeConversation.id}`
                }, () => {
                    loadMessages(activeConversation.id);
                })
                .subscribe();

            return () => {
                supabase.removeChannel(msgSub);
            };
        } else {
            setMessages([]);
        }
    }, [activeConversation]);

    useEffect(() => {
        scrollToBottom();
    }, [messages]);

    const scrollToBottom = () => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    };

    const loadConversations = async () => {
        try {
            const data = await getConversations();
            setConversations(data);
        } catch (error) {
            console.error('Failed to load conversations', error);
        }
    };

    const loadMessages = async (conversationId: string) => {
        try {
            const data = await getMessages(conversationId);
            setMessages(data);
        } catch (error) {
            console.error('Failed to load messages', error);
        }
    };

    const handleSendMessage = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!newMessage.trim() || !activeConversation || !user) return;

        setIsLoading(true);
        try {
            await sendMessage(
                activeConversation.id,
                activeConversation.phone_number,
                newMessage.trim(),
                user.id
            );
            setNewMessage('');
            // Optimistic update could go here, but Supabase realtime will catch it quickly
        } catch (error) {
            console.error('Failed to send message', error);
            alert('Failed to send message.');
        } finally {
            setIsLoading(false);
        }
    };

    const formatTime = (isoString: string) => {
        const date = new Date(isoString);
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    };

    const renderStatusIcon = (status: string) => {
        switch (status) {
            case 'SENT': return <Check size={14} />;
            case 'DELIVERED': return <CheckCheck size={14} />;
            case 'READ': return <CheckCheck size={14} color="#34B7F1" />;
            case 'RECEIVED': return null;
            case 'FAILED': return <span title="Failed">❌</span>;
            default: return <Clock size={14} />;
        }
    };

    return (
        <div className="whatsapp-inbox-container">
            <div className="conversations-sidebar">
                <div className="sidebar-header">
                    <h2><MessageCircle size={24} color="#25D366" /> Inbox</h2>
                </div>
                <div className="conversations-list">
                    {conversations.map(conv => (
                        <div 
                            key={conv.id} 
                            className={`conversation-item ${activeConversation?.id === conv.id ? 'active' : ''}`}
                            onClick={() => setActiveConversation(conv)}
                        >
                            <div className="conversation-header">
                                <span className="customer-name">{conv.customer?.full_name || conv.phone_number}</span>
                                <span className="message-time">{formatTime(conv.last_message_at)}</span>
                            </div>
                            <div className="last-message">{conv.last_message}</div>
                        </div>
                    ))}
                    {conversations.length === 0 && (
                        <div style={{ padding: 20, textAlign: 'center', color: '#aaa' }}>
                            No conversations yet.
                        </div>
                    )}
                </div>
            </div>

            {activeConversation ? (
                <div className="chat-area">
                    <div className="chat-header">
                        <div>
                            <h3>{activeConversation.customer?.full_name || activeConversation.phone_number}</h3>
                            <span className="chat-phone">{activeConversation.phone_number}</span>
                        </div>
                    </div>
                    
                    <div className="messages-list">
                        {messages.map(msg => (
                            <div 
                                key={msg.id} 
                                className={`message-bubble message-${msg.direction.toLowerCase()}`}
                            >
                                {msg.message_text}
                                <div className="message-meta">
                                    <span>{formatTime(msg.created_at)}</span>
                                    {msg.direction === 'OUTBOUND' && renderStatusIcon(msg.status)}
                                </div>
                            </div>
                        ))}
                        <div ref={messagesEndRef} />
                    </div>

                    <form className="chat-input-area" onSubmit={handleSendMessage}>
                        <input 
                            type="text" 
                            placeholder="Type a message..." 
                            value={newMessage}
                            onChange={(e) => setNewMessage(e.target.value)}
                            disabled={isLoading}
                        />
                        <button type="submit" disabled={!newMessage.trim() || isLoading}>
                            <Send size={20} />
                        </button>
                    </form>
                </div>
            ) : (
                <div className="no-chat-selected">
                    <MessageCircle size={64} opacity={0.5} />
                    <p>Select a conversation to start messaging</p>
                </div>
            )}
        </div>
    );
}
