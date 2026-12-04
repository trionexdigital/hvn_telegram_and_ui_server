import { getUserByTelegramUsername } from './userService';

export { getUserByTelegramUsername };

export const isAdmin = async (telegramUsername: string) =>
    (await getUserByTelegramUsername(telegramUsername))?.role === 'admin';
