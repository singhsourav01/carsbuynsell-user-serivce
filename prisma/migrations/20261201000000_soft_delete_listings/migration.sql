-- AlterTable
ALTER TABLE `listings` ADD COLUMN `lst_is_deleted` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `lst_deleted_at` DATETIME(3) NULL;
