-- Расписание по тренерам: каждая группа закреплена за тренером, появился уровень «индивидуально».
ALTER TABLE groups DROP CONSTRAINT IF EXISTS groups_level_check;
ALTER TABLE groups ADD CONSTRAINT groups_level_check CHECK (level IN ('all', 'master', 'individual'));

-- Прежние 15 групп без тренера скрываем с сайта и закрываем (не удаляем: на них могут ссылаться
-- участники и история посещений). Новые группы по тренерам добавляет seed при старте сервера.
UPDATE groups SET active = false, show_on_site = false
WHERE id IN ('children-mwf-0800', 'children-mwf-1500', 'children-mwf-1900', 'children-mwf-2000',
             'children-tts-0800', 'children-tts-1600', 'children-tts-1900', 'children-tts-2000',
             'adults-mwf-0800', 'adults-mwf-1200', 'adults-mwf-1300', 'adults-mwf-1900', 'adults-mwf-2100',
             'adults-tt-0800', 'adults-tt-1200');
