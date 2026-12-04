-- Azure DevOps wiki the Wiki page edits (its web URL, e.g. https://dev.azure.com/org/project/_wiki/wikis/project.wiki).
ALTER TABLE `app_settings` ADD `azureWikiUrl` text DEFAULT '' NOT NULL;
