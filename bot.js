import puppeteer from 'puppeteer';
import 'dotenv/config';

// Get API key from environment variable
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!GEMINI_API_KEY) {
  console.error('Error: GEMINI_API_KEY environment variable is not set.');
  console.error('Please set it in your .env file: GEMINI_API_KEY="your-api-key-here"');
  process.exit(1);
}

// Helper function to replace deprecated waitForTimeout
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

class SkribblAIBot {
  constructor() {
    this.browser = null;
    this.page = null;
    this.conversationHistory = [];
    this.processedMessages = new Set(); // Track processed messages by fullText
    this.isProcessing = false; // Prevent concurrent processing
    this.lastResponseTime = 0; // Rate limiting
    this.minResponseInterval = 1000; // Minimum 3 seconds between responses
  }

  async initialize() {
    console.log('🤖 Starting Skribbl.io AI Bot...');
    
    // Launch browser
    this.browser = await puppeteer.launch({
      headless: false, // Set to true to hide browser window
      defaultViewport: null,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    this.page = await this.browser.newPage();
    
    // Navigate to skribbl.io
    await this.page.goto('https://skribbl.io', { waitUntil: 'networkidle2' });
    
    console.log('✅ Browser opened. Please manually join a game room.');
    console.log('💡 Players can trigger the AI by starting messages with "ai" (e.g., "ai hello there")');
    
    // Wait for user to join a game (looking for chat input)
    await this.waitForGameToStart();
    
    // Debug: Check what chat elements are available
    await this.debugChatElements();
    
    // Start monitoring chat
    await this.startChatMonitoring();
  }

  async debugChatElements() {
    try {
      const chatInfo = await this.page.evaluate(() => {
        const inputs = document.querySelectorAll('input[type="text"]');
        const chatForms = document.querySelectorAll('.chat-form');
        const gameChat = document.querySelector('#game-chat');
        
        return {
          totalInputs: inputs.length,
          totalChatForms: chatForms.length,
          gameChatExists: !!gameChat,
          inputTypes: Array.from(inputs).map(input => ({
            placeholder: input.placeholder,
            visible: input.style.display !== 'none',
            parent: input.parentElement.className
          }))
        };
      });
      
      console.log('🔍 Debug - Chat elements found:', chatInfo);
    } catch (error) {
      console.log('🔍 Debug failed:', error.message);
    }
  }

  async waitForGameToStart() {
    console.log('⏳ Waiting for you to join a game...');
    
    // Wait for the main game chat input (not mobile version)
    await this.page.waitForSelector('#game-chat .chat-form input', { timeout: 0 });
    
    console.log('🎮 Game detected! AI bot is now active.');
  }

  async startChatMonitoring() {
    // Monitor for new chat messages - increased interval to reduce race conditions
    setInterval(async () => {
      // Skip if already processing a message
      if (this.isProcessing) {
        return;
      }

      try {
        await this.checkForNewMessages();
      } catch (error) {
        console.error('Error monitoring chat:', error.message);
      }
    }, 2000); // Increased to 2 seconds to reduce load and race conditions
  }

  async checkForNewMessages() {
    try {
      // Get ONLY the latest chat message
      const latestMessage = await this.page.evaluate(() => {
        const chatMessages = document.querySelectorAll('#game-chat .chat-content p');
        if (chatMessages.length === 0) return null;
        
        // Get the very last message
        const lastMsg = chatMessages[chatMessages.length - 1];
        const fullText = lastMsg.textContent.trim();
        
        // Skip empty messages
        if (!fullText) return null;
        
        // Look for regular chat messages with ":" indicating player: message format
        if (fullText.includes(':')) {
          const colonIndex = fullText.indexOf(':');
          const player = fullText.substring(0, colonIndex).trim();
          const content = fullText.substring(colonIndex + 1).trim();
          
          // Make sure it's not a system message
          if (player && content && !fullText.includes(' is drawing') && !fullText.includes(' guessed') && !fullText.includes(' left') && !fullText.includes(' joined')) {
            return { player, content, fullText };
          }
        }
        
        return null;
      });

      if (!latestMessage) return;

      // Skip if it's the same message we just processed
      if (this.processedMessages.has(latestMessage.fullText)) return;
      
      console.log(`💬 Latest chat: "${latestMessage.fullText}"`);
      
      // Check if message starts with "ai " (case insensitive)
      if (latestMessage.content.toLowerCase().startsWith('ai ')) {
        const prompt = latestMessage.content.substring(3).trim(); // Remove "ai " prefix
        
        if (prompt.length > 0) {
          // Mark as processed immediately to prevent duplicates
          this.processedMessages.add(latestMessage.fullText);
          
          // Clean up old processed messages (keep last 20)
          if (this.processedMessages.size > 20) {
            const messagesArray = Array.from(this.processedMessages);
            this.processedMessages = new Set(messagesArray.slice(-10));
          }
          
          console.log(`📝 ${latestMessage.player}: ai ${prompt}`);
          await this.respondToMessage(prompt, latestMessage.player);
        }
      }
    } catch (error) {
      // Silently handle page navigation errors
      if (!error.message.includes('Execution context was destroyed')) {
        console.error('Error checking messages:', error.message);
      }
    }
  }

  async respondToMessage(prompt, fromPlayer) {
    // Rate limiting check
    const now = Date.now();
    if (now - this.lastResponseTime < this.minResponseInterval) {
      console.log(`⏸️ Rate limited. Waiting ${Math.ceil((this.minResponseInterval - (now - this.lastResponseTime)) / 1000)}s before responding...`);
      return;
    }

    // Set processing flag
    this.isProcessing = true;
    
    try {
      console.log('🤔 Thinking...');
      
      // Add context about being in skribbl.io
      const contextualPrompt = `You are an AI assistant in a skribbl.io game (online drawing/guessing game). 
A player named "${fromPlayer}" asked: "${prompt}"

Please respond in a friendly, brief way (keep it under 80 characters since it's a chat game). 
Don't mention that you're an AI unless specifically asked. Be helpful and engaging!`;

      const response = await this.sendToGemini(contextualPrompt);
      
      if (response) {
        await this.sendChatMessage(response);
        console.log(`🤖 Responded: ${response}`);
        this.lastResponseTime = Date.now();
      }
    } catch (error) {
      console.error('Error responding to message:', error.message);
      await this.sendChatMessage("Sorry, I'm having trouble thinking right now! 🤖");
      this.lastResponseTime = Date.now();
    } finally {
      // Clear processing flag
      this.isProcessing = false;
    }
  }

  async sendToGemini(userMessage) {
    // Add user message to history
    this.conversationHistory.push({
      role: "user",
      parts: [{ text: userMessage }]
    });

    // Keep conversation history manageable (last 10 exchanges)
    if (this.conversationHistory.length > 20) {
      this.conversationHistory = this.conversationHistory.slice(-20);
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-exp:generateContent?key=${GEMINI_API_KEY}`;
    
    const requestBody = {
      contents: this.conversationHistory,
      generationConfig: {
        maxOutputTokens: 80, // Reduced for shorter responses
        temperature: 0.9
      }
    };

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody)
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      
      if (data.candidates && data.candidates[0] && data.candidates[0].content) {
        const generatedText = data.candidates[0].content.parts[0].text;
        
        // Add assistant response to history
        this.conversationHistory.push({
          role: "model",
          parts: [{ text: generatedText }]
        });
        
        return generatedText;
      } else {
        console.log('No response generated from Gemini');
        return null;
      }
    } catch (error) {
      console.error('Gemini API Error:', error.message);
      return null;
    }
  }

  async sendChatMessage(message) {
    try {
      // Target the main chat input specifically (not mobile version)
      const chatSelector = '#game-chat .chat-form input';
      await this.page.waitForSelector(chatSelector, { timeout: 5000 });
      
      // Check if element is visible and enabled
      const isVisible = await this.page.evaluate((selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && !element.disabled;
      }, chatSelector);
      
      if (!isVisible) {
        console.log('❌ Chat input not visible or disabled');
        return;
      }
      
      // Focus and clear the input
      await this.page.focus(chatSelector);
      await this.page.keyboard.down('Control');
      await this.page.keyboard.press('a');
      await this.page.keyboard.up('Control');
      
      // Type the message
      await this.page.type(chatSelector, message);
      
      // Press Enter to send
      await this.page.keyboard.press('Enter');
      
      console.log('✅ Message sent successfully');
      
      // Use delay helper instead of deprecated waitForTimeout
      await delay(1000);
    } catch (error) {
      console.error('❌ Error sending chat message:', error.message);
      
      // Try alternative method using form submission
      try {
        console.log('🔄 Trying alternative input method...');
        await this.page.evaluate((msg) => {
          const input = document.querySelector('#game-chat .chat-form input');
          if (input) {
            input.value = msg;
            input.focus();
            // Trigger form submission
            const form = input.closest('form');
            if (form) {
              form.dispatchEvent(new Event('submit'));
            } else {
              // Trigger Enter key event
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13 }));
            }
          }
        }, message);
        console.log('✅ Message sent via alternative method');
      } catch (altError) {
        console.error('❌ Alternative method also failed:', altError.message);
      }
    }
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
    }
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n👋 Shutting down bot...');
  if (bot) {
    await bot.close();
  }
  process.exit(0);
});

// Start the bot
const bot = new SkribblAIBot();

try {
  await bot.initialize();
  
  // Keep the process running
  console.log('🎯 Bot is running! Press Ctrl+C to stop.');
  setInterval(() => {}, 1000);
} catch (error) {
  console.error('Failed to start bot:', error.message);
  process.exit(1);
}