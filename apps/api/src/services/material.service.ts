import { ListMaterialDto } from '@/dtos/material.dto';
import HttpException from '@exceptions/HttpException';
import { logger } from '@utils/logger';
import { Language, linksMail } from '@utils/mail-texts';
import config from 'config';
import { createClient, WebDAVClient } from "webdav";

import MailService from './mail.service';
import { statsService } from './stats.service';

const MATERIAL_DIR = "/altklausuren";
const SHARE_DAYS = 7;

export interface MaterialInfo extends ListMaterialDto {
    updated?: string;
}

interface OcsShareResponse {
    ocs?: {
        meta?: { status?: string, message?: string };
        data?: { url: string };
    };
}

const plainEtag = (etag: string): string => etag.replace(/&quot;|"/g, "");

class MaterialService {

    private createWebDavClient(): WebDAVClient {
        return createClient(config.get('accHost'), {
            username: config.get('accUsername'),
            password: config.get('accPassword')
        });
    }

    public async getMaterials(): Promise<MaterialInfo[]> {
        const client = this.createWebDavClient();

        const files = (await client.getDirectoryContents(MATERIAL_DIR)) as {basename: string, type: string, etag: string, lastmod: string}[];

        return files.filter(f => f.type === 'directory').map(file => {
            // Nextcloud propagates changes of contained files to the folder's modification time
            const updated = new Date(file.lastmod);
            return {
                name: file.basename,
                etag: plainEtag(file.etag),
                updated: isNaN(updated.getTime()) ? undefined : updated.toISOString(),
            };
        });
    }

    public async createShares(modules: ListMaterialDto[], email: string, lang: Language = 'de'): Promise<void> {
        const client = this.createWebDavClient();
        const mail = new MailService();

        const files = (await client.getDirectoryContents(MATERIAL_DIR)) as {filename: string, basename: string, type: string}[];
        // Matched by name, the folder's ETag changes as soon as a file inside it is added
        const selectedFiles = files.filter(file => file.type === 'directory' && modules.some(m => m.name === file.basename));
        if (selectedFiles.length === 0) {
            throw new HttpException(404, "Die ausgewählten Module wurden nicht gefunden");
        }

        const urls: {name: string, url: string}[] = [];

        const expire = new Date();
        expire.setDate(expire.getDate() + SHARE_DAYS);

        for (const file of selectedFiles) {
            urls.push(await this.createPublicShare(file.filename, file.basename, expire));
        }

        let linksFormatted = "";
        urls.forEach(link => linksFormatted += link.name + " ~> " + link.url + "\n")

        const { subject, text } = linksMail(lang, linksFormatted, expire);
        await mail.mail(email, subject, text);
        selectedFiles.forEach(file => statsService.record('modul', file.basename));
    }

    // Creates a read-only public link share (shareType=3) via the OCS API of the same server as accHost.
    // Works with ownCloud and Nextcloud: ownCloud reads "name", Nextcloud "label", each ignores the other
    private async createPublicShare(path: string, name: string, expire: Date): Promise<{name: string, url: string}> {
        const ocsUrl = new URL("/ocs/v2.php/apps/files_sharing/api/v1/shares", config.get<string>('accHost'));
        ocsUrl.search = new URLSearchParams({
            format: "json",
            name,
            label: name,
            path,
            shareType: "3",
            permissions: "1",
            expireDate: expire.toISOString().slice(0, 10),
        }).toString();

        const basicLogin = Buffer.from(config.get("accUsername") + ":" + config.get("accPassword")).toString('base64');
        const response = await fetch(ocsUrl, {
            method: "POST",
            headers: {
                "Authorization": "Basic " + basicLogin,
                "OCS-APIRequest": "true",
            },
        });

        const body: OcsShareResponse | undefined = await response.json().catch(() => undefined);
        const share = body?.ocs?.data;
        if (!response.ok || body?.ocs?.meta?.status !== "ok" || !share) {
            logger.error(`Share for "${name}" failed: HTTP ${response.status}, ${body?.ocs?.meta?.message}`);
            throw new HttpException(502, `Freigabe für "${name}" konnte nicht erstellt werden`);
        }

        return { name, url: share.url };
    }

}

export default MaterialService;
