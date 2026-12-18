import { StackProps } from "aws-cdk-lib";

export interface PipelineStackProps extends StackProps {
    envName: string;
    infrastructureRepoName: string;
    infrastructureBranchName: string;
    repoOwner: string;
    domain: string;
    subdomain: string;
    angularAppRepoName: string;
    angularBranchName: string;
    description: string;
    build: string;
    // Prod only: existing CloudFront certificate (apex, www, wildcard) managed outside this stack
    cloudfrontCertificateArn?: string;
    // Prod only: existing CloudFront Function that 301-redirects the apex domain to www
    wwwRedirectFunctionArn?: string;
}