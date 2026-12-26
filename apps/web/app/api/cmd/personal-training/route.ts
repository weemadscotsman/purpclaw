import { makeCmdRoute } from '../_invoke';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const route = makeCmdRoute('personal-training');
export const GET = route.GET;
export const POST = route.POST;
