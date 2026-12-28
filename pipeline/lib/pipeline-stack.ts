import { Construct } from 'constructs';
import { PipelineStackProps } from '../models/pipeline';
import { CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { CompositePrincipal, PolicyDocument, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { Artifact, Pipeline } from 'aws-cdk-lib/aws-codepipeline';
import { BuildSpec, LinuxBuildImage, PipelineProject, Cache, LocalCacheMode } from 'aws-cdk-lib/aws-codebuild';
import { CodeBuildAction, GitHubSourceAction, S3DeployAction } from 'aws-cdk-lib/aws-codepipeline-actions';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { Certificate, CertificateValidation, ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { Distribution, Function as CloudFrontFunction, FunctionCode, FunctionEventType, FunctionRuntime, KeyValueStore, OriginAccessIdentity, ResponseHeadersPolicy, ViewerProtocolPolicy } from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin} from 'aws-cdk-lib/aws-cloudfront-origins';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';

export class PipelineStack extends Stack {
  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);

    //#region Props
    // Destructure the props so that we can use the individual variables in this file
    const {
      envName,
      infrastructureRepoName,
      infrastructureBranchName,
      repoOwner,
      domain,
      subdomain,
      angularAppRepoName,
      angularBranchName,
      description,
      build,
      cloudfrontCertificateArn,
      wwwRedirectFunctionArn
    } = props;

    //#endregion

    //#region Github

    // Get Github Token
    const gitHubToken = Secret.fromSecretAttributes(this, "github-token", {
      secretCompleteArn:
        "arn:aws:secretsmanager:us-east-1:700081520826:secret:github-token-UG7mOa"
    });

    // Create new role for github
    const infrastructureDeployRole = new Role(this, "InfrastructureDeployRole", {
      assumedBy: new CompositePrincipal(
        new ServicePrincipal('codebuild.amazonaws.com'),
        new ServicePrincipal('codepipeline.amazonaws.com')
      ),

      // Associate Permissions (Policies) to new role
      inlinePolicies: {
        CdkDeployPermissions: new PolicyDocument({
          statements: [
            new PolicyStatement({
              actions: ['sts:AssumeRole'],
              resources: ['arn:aws:iam::*:role/cdk-*']
            })
          ]
        })
      }
    });

    //#endregion

    //#region S3 Buckets

    // Creaate S3 Bucket to hold Angular Files
    const angularBucket = new Bucket(this, 'JTAppBucket',
      {
        bucketName: `jayteewashington-${envName}-frontend-angular-bucket`,
        autoDeleteObjects: true,
        removalPolicy: RemovalPolicy.DESTROY
      }
    );

    // Create S3 Bucket to hold Artifacts
    const artifactBucket = new Bucket(this, 'JTArtifactsBucket',
      {
        bucketName: `jayteewashington-${envName}-codepipeline-artifact-bucket`,
        autoDeleteObjects: true,
        removalPolicy: RemovalPolicy.DESTROY
      }
    );
    //#endregion

    //#region Domain

    // concat the domain name. If prod, the subdomain will be blank. Taken from the cdk.json file
    const domainName = `${subdomain}${domain}`; // eg. dev.jayteewashington.com
    const wwwDomain = subdomain == '' ? 'www.' : ''; // eg. BLANK || www.
    const certName = `${wwwDomain}${domainName}`; //eg. dev.jayteewashington.com || www.jayteewashington.com

    // creating a hosted zone for the certificate and other items needed for this application
    const hostedZone = new HostedZone(
      this,
      "HostedZone",
      {
        zoneName: domainName
      }
    );

    // Creating SSL certificate

    let certificate = certName == domainName ?
      new Certificate(
        this,
        "SSLCert",
        {
          domainName: domainName,
          validation: CertificateValidation.fromDns(hostedZone)
        }
      ) :
      new Certificate(
        this,
        "SSLCert",
        {
          domainName: domainName,
          subjectAlternativeNames: [ certName ],
          validation: CertificateValidation.fromDns(hostedZone)
        }
      )

    // Prod serves CloudFront with an existing certificate (apex, www and wildcard) created outside
    // this stack. The stack's own SSLCert above was deleted in ACM; it is retained so CloudFormation
    // never tries to delete it (or its DNS validation record, which the live certificate shares).
    let viewerCertificate: ICertificate = certificate;
    if (cloudfrontCertificateArn) {
      certificate.applyRemovalPolicy(RemovalPolicy.RETAIN);
      viewerCertificate = Certificate.fromCertificateArn(this, 'CloudFrontCertificate', cloudfrontCertificateArn);
    }

    // Note: in prod, the www A/AAAA alias records and the apex AAAA record point at CloudFront and
    // are managed outside this stack (the www CNAME this stack used to create was replaced by hand).

    // Only access into the App should be through CloudFront. Granting only READ to S3 bucket
    const originAccessIdentity = new OriginAccessIdentity(
      this,
      'OriginAccessIdentity'
    );

    angularBucket.grantRead(originAccessIdentity);

    //#endregion

    //#region CloudFront

    // DEV is private: password-protected (HTTP Basic Auth) and hidden from search engines
    const isPrivate = envName === 'dev';
    let privateBehavior = {};

    if (isPrivate) {
      // Holds the expected Authorization header under the key 'basic-auth'.
      // The value is set by hand after deploy so the password never lives in code or CloudFormation.
      const authStore = new KeyValueStore(this, 'DevBasicAuthStore', {
        keyValueStoreName: `${envName}-jayteewashington-basic-auth`,
        comment: `Basic auth credentials for ${domainName}`
      });

      const authFunction = new CloudFrontFunction(this, 'DevBasicAuthFunction', {
        functionName: `${envName}-jayteewashington-basic-auth`,
        comment: `Requires a username and password for ${domainName}`,
        runtime: FunctionRuntime.JS_2_0,
        keyValueStore: authStore,
        code: FunctionCode.fromInline(`
import cf from 'cloudfront';
const kvs = cf.kvs('${authStore.keyValueStoreId}');

async function handler(event) {
  const request = event.request;
  const provided = request.headers.authorization && request.headers.authorization.value;
  let expected = null;
  try {
    expected = await kvs.get('basic-auth');
  } catch (e) {
    // Key not set yet: fail closed
  }
  if (expected && provided === expected) {
    return request;
  }
  return {
    statusCode: 401,
    statusDescription: 'Unauthorized',
    headers: {
      'www-authenticate': { value: 'Basic realm="${domainName}", charset="UTF-8"' },
      'x-robots-tag': { value: 'noindex, nofollow' },
      'cache-control': { value: 'no-store' }
    }
  };
}`)
      });

      // Tell crawlers never to index anything served from this site
      const noIndexPolicy = new ResponseHeadersPolicy(this, 'DevNoIndexHeaders', {
        responseHeadersPolicyName: `${envName}-jayteewashington-noindex`,
        customHeadersBehavior: {
          customHeaders: [
            { header: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive', override: true }
          ]
        }
      });

      privateBehavior = {
        functionAssociations: [
          { function: authFunction, eventType: FunctionEventType.VIEWER_REQUEST }
        ],
        responseHeadersPolicy: noIndexPolicy
      };

      new CfnOutput(this, 'DevBasicAuthStoreArn', { value: authStore.keyValueStoreArn });
    }

    // Prod: existing CloudFront Function (managed outside this stack) that 301-redirects the apex to www
    const wwwRedirectBehavior = wwwRedirectFunctionArn ? {
      functionAssociations: [{
        function: CloudFrontFunction.fromFunctionAttributes(this, 'WwwRedirectFunction', {
          functionArn: wwwRedirectFunctionArn,
          functionName: wwwRedirectFunctionArn.split('/').pop() as string,
          functionRuntime: FunctionRuntime.JS_2_0.value
        }),
        eventType: FunctionEventType.VIEWER_REQUEST
      }]
    } : {};

    const distribution = new Distribution(
      this,
      `JTCloudFrontApplication`,
      {
        defaultRootObject: 'index.html',
        defaultBehavior: {
          origin: S3BucketOrigin.withOriginAccessControl(angularBucket),
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          ...privateBehavior,
          ...wwwRedirectBehavior
        },
        // Prod serves both www and the apex (the apex is redirected to www by the function above)
        domainNames: certName == domainName ? [ domainName ] : [ certName, domainName ],
        certificate: viewerCertificate,
        // Serve index.html for unknown paths so Angular routes (and its 404 page) work when typed,
        // bookmarked or refreshed, e.g. /resume or /admin. S3 answers 403 for a missing file.
        // Dev's password check answers 401, which isn't listed, so it still applies.
        errorResponses: [403, 404].map(httpStatus => ({
          httpStatus,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
          ttl: Duration.seconds(10)
        }))
      }
    );

    // Creation of Records
    const arecord = new ARecord(
      this,
      'ARecord',
      {
        zone: hostedZone,
        target: RecordTarget.fromAlias(new CloudFrontTarget(distribution))
      }
    )

    //#endregion

    //#region Artifacts

    // Create Artifacts
    const infrastructureSourceOutput = new Artifact('InfrastructureSourceOutput');
    const angularSourceOutput = new Artifact('AngularSourceOutput');
    const angularBuildOutput = new Artifact('AngularBuildOutput');

    //#endregion

    //#region Angular Pipeline Project

    const angularPipelineBuildProject = new PipelineProject(
      this,
      'angularBuildProject',
      {
        environment: {
          buildImage: LinuxBuildImage.AMAZON_LINUX_2_5
        },
        buildSpec: BuildSpec.fromObject({
          version: '0.2',
          phases: {
            install: {
              'runtime-versions': {
                nodejs: '22.x'
              },
              commands: [
                'npm install',
                'npm install -g @angular/cli'
              ]
            },
            build: {
              commands: [
                'echo Building Angular Application...',
                `ng build --configuration ${build}`
              ]
            }
          },
          artifacts: {
            files: '**/*',
            'base-directory': 'dist/browser'
          },
          cache: {
            paths: [
              'node_modules/**/*'
            ]
          }
        }),
        cache: Cache.local(LocalCacheMode.CUSTOM)
      }
    )

    //#endregion

    //#region Infrastructure Pipeline Project

    const infrastructureBuildProject = new PipelineProject(
      this,
      'InfrastructureProject',
      {
        role: infrastructureDeployRole,
        environment: {
          buildImage: LinuxBuildImage.AMAZON_LINUX_2_5 // for some reason, if not stated, it'll use Node version from the past
        },
        environmentVariables: {
          DEPLOY_ENVIRONMENT: {
            value: envName
          }
        },
        buildSpec: BuildSpec.fromObject({
          version: '0.2',
          env: {
            account: process.env.CDK_DEFAULT_ACCOUNT,
            region: process.env.CDK_DEFAULT_REGION
          },
          phases: {
            install: {
              'runtime-versions': {
                nodejs: '22.x'
              },
              commands: [
                'npm install -g aws-cdk',
                'cd infrastructure',
                'npm install'
              ]
            },
            build: {
              commands: [
                `cdk deploy --context env=${envName}`
              ]
            }
          }
        })
      }
    );

    //#endregion

    //#region Cache Invalidation Project

    // After the new build is in S3, clear CloudFront's cache so visitors get the new index.html
    // immediately instead of a cached copy (up to 24 hours) that points at the previous build.
    const invalidateCacheProject = new PipelineProject(
      this,
      'InvalidateCacheProject',
      {
        environment: {
          buildImage: LinuxBuildImage.AMAZON_LINUX_2_5
        },
        environmentVariables: {
          DISTRIBUTION_ID: {
            value: distribution.distributionId
          }
        },
        buildSpec: BuildSpec.fromObject({
          version: '0.2',
          phases: {
            build: {
              commands: [
                'INVALIDATION_ID=$(aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" --paths "/*" --query Invalidation.Id --output text)',
                'echo "Created invalidation $INVALIDATION_ID"',
                'aws cloudfront wait invalidation-completed --distribution-id "$DISTRIBUTION_ID" --id "$INVALIDATION_ID"',
                'echo "Invalidation $INVALIDATION_ID complete"'
              ]
            }
          }
        })
      }
    );

    distribution.grantCreateInvalidation(invalidateCacheProject);
    invalidateCacheProject.addToRolePolicy(new PolicyStatement({
      actions: ['cloudfront:GetInvalidation'],
      resources: [`arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`]
    }));

    //#endregion

    //#region Pipeline

    // Create new Pipeline that will exist in the Project
    const pipeline = new Pipeline(
      this,
      'CIPipeline',
      {
        pipelineName: `${envName}-CI-Pipeline`,
        role: infrastructureDeployRole,
        artifactBucket 
      }
    )

    // Add Source Stage
    pipeline.addStage({
      stageName: 'Source',
      actions: [
        new GitHubSourceAction(
          {
            owner: repoOwner,
            repo: angularAppRepoName,
            actionName: 'AngularSourceV2',
            branch: angularBranchName,
            output: angularSourceOutput,
            oauthToken: gitHubToken.secretValue
          }
        ),
        new GitHubSourceAction(
          {
            owner: repoOwner,
            repo: infrastructureRepoName,
            actionName: 'InfrastructureSourceV2',
            branch: infrastructureBranchName,
            output: infrastructureSourceOutput,
            oauthToken: gitHubToken.secretValue
          }
        )
      ]
    })

    /* 
    "If you rotate the value in the Secret, you must also change at least one property of the CodePipeline to force CloudFormation to re-read the secret."
    https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_codepipeline_actions.GitHubSourceActionProps.html
    */

    // Add Build Stage
    pipeline.addStage({
      stageName: 'Build',
      actions: [
        new CodeBuildAction({
          actionName: 'BuildAngular',
          project: angularPipelineBuildProject, 
          input: angularSourceOutput,
          outputs: [ angularBuildOutput ]
        })
      ]
    });

    // Add Deployment Stage
    pipeline.addStage({
      stageName: 'Deploy',
      actions: [
        new S3DeployAction({
          actionName: 'DeployAngularApp',
          bucket: angularBucket,
          input: angularBuildOutput,
          extract: true // pulls everything out of the dist folder and into the root directory of S3 bucket
        }),
        new CodeBuildAction({
          actionName: 'DeployCdkInfrastructure',
          project: infrastructureBuildProject, 
          input: infrastructureSourceOutput,
          role: infrastructureDeployRole
        }),
        new CodeBuildAction({
          actionName: 'InvalidateCloudFrontCache',
          project: invalidateCacheProject,
          input: angularBuildOutput,
          runOrder: 2 // after DeployAngularApp has uploaded the new build to S3
        })
      ]
    });
  
    //#endregion
  }
}
