import { CommandRouter } from '../../core/router/commandRouter';
import { registerPostpaidMenu } from './commands/postpaidMenu';
import { registerListPostpaidFlow } from './flows/listPostpaidFlow';
import { registerSearchPostpaidFlow } from './flows/searchPostpaidFlow';
import { registerDetailPostpaidFlow } from './flows/detailPostpaidFlow';
import { registerEditPostpaidFlow } from './flows/editPostpaidFlow';
import { registerBillingFlow } from './flows/billingFlow';

export function registerPostpaidFeature(router: CommandRouter) {
    registerBillingFlow(router);
    registerPostpaidMenu(router);
    registerListPostpaidFlow(router);
    registerSearchPostpaidFlow(router);
    registerDetailPostpaidFlow(router);
    registerEditPostpaidFlow(router);
}
