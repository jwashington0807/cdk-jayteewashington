import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { InfrastructureStackProps } from '../models/infrastructure';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { CfnOutput, Duration, RemovalPolicy } from 'aws-cdk-lib';
import { ApiKey, AuthorizationType, BasePathMapping, CognitoUserPoolsAuthorizer, Cors, DomainName, EndpointType, LambdaIntegration, LambdaRestApi, ResponseType, RestApi, Stage, UsagePlan } from 'aws-cdk-lib/aws-apigateway';
import { AccountRecovery, CfnUserPoolGroup, Mfa, OAuthScope, UserPool, UserPoolClientIdentityProvider } from 'aws-cdk-lib/aws-cognito';
import { BaseLambda } from '../src/lambda/lambda-config-base-class';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BaseIam } from '../src/iam/iam-base-class';
import { Certificate, CertificateValidation } from 'aws-cdk-lib/aws-certificatemanager';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { BlockPublicAccess, BucketEncryption, HttpMethods } from 'aws-cdk-lib/aws-s3';
import { CachePolicy, Distribution, ResponseHeadersPolicy, ViewerProtocolPolicy } from 'aws-cdk-lib/aws-cloudfront';
import { S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { Rule, RuleTargetInput, Schedule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { BaseDynamoDbTable } from '../src/dynamodb/dynamo-db-base-class';
import { AttributeType } from 'aws-cdk-lib/aws-dynamodb';

export class InfrastructureStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: InfrastructureStackProps) {
    super(scope, id, props);

    const { DEPLOY_ENVIRONMENT, HOSTED_ZONE_ID } = props;

    //#region Parameters

    // Context Variables
    const envContext = this.node.tryGetContext("env");
    const env = this.node.tryGetContext(envContext);

    // Get API Variables
    const apiDomain: string = env.api;
    const apistage: string = 'v1';

    // Get API certificate by ARN
    const certificate = Certificate.fromCertificateArn(this, 'Certificate', env.sslcertarn);

    // Log Info
    console.log(`Domain Configured - ${env.origin}`);
    console.log(`${DEPLOY_ENVIRONMENT} environment detected`);
    console.log(`API Stage: ${apistage}`);

    //#endregion

    //#region S3

    // Create Infrastructure Bucket
    const infrastructureBucket = new Bucket(
      this,
      'InfrastructureBucket', 
      {
        bucketName: `jayteewashington-${DEPLOY_ENVIRONMENT}-infrastructure-bucket`,
        removalPolicy: RemovalPolicy.DESTROY
      }
    );

    //#endregion

    //#region Simple Email Service

    // Create SES Lambda Role
    const emailLambdaRole = new BaseIam(this, 'jayteewashington-ses-role', {
      roleName: `${DEPLOY_ENVIRONMENT}-SesSenderRole`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      managedPolicyName: 'AmazonSESFullAccess',
      policyStatementActions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents']
    });

    //#endregion
    
    //#region Lambdas

    // reCAPTCHA secret key lives in SSM Parameter Store (SecureString), created outside CDK
    // so the secret never appears in code or CloudFormation templates
    const recaptchaSecretParam = `/jayteewashington/${DEPLOY_ENVIRONMENT}/recaptcha-secret`;
    emailLambdaRole.addToPrincipalPolicy(new PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${recaptchaSecretParam}`]
    }));

    // Define Lambda Functions
    const lambdafunction = new BaseLambda(this, `jayteewashington-email-lambda`, {
      entry: 'src/lambda/emailnotification.ts',
      name: `${DEPLOY_ENVIRONMENT}-jayteewashington-contact-email`,
      roles: emailLambdaRole,
      environment: {
        URLTO: env.email,
        ORIGIN: env.origin,
        RECAPTCHA_SECRET_PARAM: recaptchaSecretParam,
        RECAPTCHA_MIN_SCORE: '0.5'
      }
    });

    const testfunction = new BaseLambda(this, `jayteewashington-test-lambda`, {
      entry: 'src/lambda/test.ts',
      name: `${DEPLOY_ENVIRONMENT}-jayteewashington-test-message`
    });

    //#endregion

    //#region API Gateway

    // Define API Gateway
    const api = new RestApi(this, `jayteewashington-api-gateway`, {
      restApiName: `${DEPLOY_ENVIRONMENT}-jayteewashington-api-gateway`,
      description: `This service is used with an Angular Front-End to process data for the ${DEPLOY_ENVIRONMENT} environment`,
      endpointConfiguration: { types: [ EndpointType.REGIONAL ] },
      deployOptions: {
        stageName: DEPLOY_ENVIRONMENT,
        // A contact form needs very little capacity; cap it so bots can't flood the API
        throttlingRateLimit: 1,   // steady-state requests per second
        throttlingBurstLimit: 5   // max concurrent burst
      },
      /*defaultCorsPreflightOptions: {
        allowOrigins: [ env.origin ],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['Content-Type', 
          'Authorization',
          'Accept',
          'X-Requested-With'
        ],
        allowCredentials: true,
      },*/
    });

    // Configure Custom Domain for API Gateway
    const apiDomainName = new DomainName(this, `${DEPLOY_ENVIRONMENT}-api-gateway-domain`, {
      domainName: apiDomain,
      certificate: certificate
    });

    // Associate the Custom domain that we created with new APIGateway using BasePathMapping:
    new BasePathMapping(this, `${DEPLOY_ENVIRONMENT}-api-gateway-mapping`, {
      domainName: apiDomainName,
      restApi: api
    });

    //#endregion

    //#region Construct Integration and API Resources

    // Define Lambda Integration
    const contactEmailIntegration = new LambdaIntegration(lambdafunction);
    const testEmailIntegration = new LambdaIntegration(testfunction);

    const versionStage = api.root.addResource(apistage);
    // The contact form sends JSON to a different address than the site's, so the browser asks first
    // with an OPTIONS request (CORS preflight). Without an answer to it, the message is never sent.
    versionStage.addResource('email', {
      defaultCorsPreflightOptions: {
        allowOrigins: [ env.origin ],
        allowMethods: [ 'POST', 'OPTIONS' ],
        allowHeaders: [ 'Content-Type' ]
      }
    }).addMethod('POST', contactEmailIntegration);
    versionStage.addResource('test').addMethod('GET', testEmailIntegration);

    //#endregion

    //#region Admin sign-in (Cognito)

    // Switched on per environment in cdk.json ("adminSignIn": true), so it can be tried on dev first
    if (env.adminSignIn) {
      // Origins the admin pages run on: the site itself, plus the local Angular server on dev
      const adminOrigins: string[] = [ env.origin, ...(DEPLOY_ENVIRONMENT === 'dev' ? [ 'http://localhost:4200' ] : []) ];

      // The admin accounts. Nobody can sign up: accounts are created by hand in the Cognito console.
      // Every sign-in needs a code from an authenticator app as well as the password.
      const adminUserPool = new UserPool(this, 'AdminUserPool', {
        userPoolName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admins`,
        selfSignUpEnabled: false,
        signInAliases: { email: true },
        standardAttributes: { email: { required: true, mutable: true } },
        mfa: Mfa.REQUIRED,
        mfaSecondFactor: { sms: false, otp: true },
        passwordPolicy: { minLength: 12, requireLowercase: true, requireUppercase: true, requireDigits: true, requireSymbols: false },
        accountRecovery: AccountRecovery.EMAIL_ONLY,
        // Keep the accounts if the stack is ever deleted or the pool replaced by mistake
        removalPolicy: RemovalPolicy.RETAIN,
        deletionProtection: true
      });

      // Only members of this group can use admin endpoints (checked in each admin Lambda)
      new CfnUserPoolGroup(this, 'AdminsGroup', {
        userPoolId: adminUserPool.userPoolId,
        groupName: 'admins',
        description: 'Can use the admin area of jayteewashington.com'
      });

      // Cognito's hosted sign-in page, e.g. https://dev-jayteewashington.auth.us-east-1.amazoncognito.com
      const adminDomain = adminUserPool.addDomain('AdminSignInDomain', {
        cognitoDomain: { domainPrefix: `${DEPLOY_ENVIRONMENT}-jayteewashington` }
      });

      // The Angular site signs in with the authorization code flow and PKCE (no client secret,
      // since a browser app can't keep one). Cognito returns to the home page, which finishes the
      // sign-in and moves on to the admin area.
      const adminClient = adminUserPool.addClient('AdminWebClient', {
        userPoolClientName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-web`,
        generateSecret: false,
        supportedIdentityProviders: [ UserPoolClientIdentityProvider.COGNITO ],
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [ OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE ],
          callbackUrls: adminOrigins.map(origin => `${origin}/`),
          logoutUrls: adminOrigins.map(origin => `${origin}/`)
        },
        preventUserExistenceErrors: true,
        idTokenValidity: Duration.hours(1),
        accessTokenValidity: Duration.hours(1),
        refreshTokenValidity: Duration.days(1)
      });

      // Checks the sign-in token on admin endpoints before any code runs
      const adminAuthorizer = new CognitoUserPoolsAuthorizer(this, 'AdminAuthorizer', {
        authorizerName: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-authorizer`,
        cognitoUserPools: [ adminUserPool ]
      });

      const adminMeFunction = new BaseLambda(this, 'jayteewashington-admin-me-lambda', {
        entry: 'src/lambda/adminme.ts',
        name: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-me`,
        environment: { ALLOWED_ORIGINS: adminOrigins.join(',') }
      });

      // /v1/admin/...: every method here requires a signed-in admin. The browser sends an
      // Authorization header, so it asks first with an OPTIONS request (CORS preflight).
      const adminResource = versionStage.addResource('admin', {
        defaultCorsPreflightOptions: {
          allowOrigins: adminOrigins,
          allowMethods: [ 'GET', 'POST', 'PUT', 'DELETE', 'OPTIONS' ],
          allowHeaders: [ 'Authorization', 'Content-Type' ]
        },
        defaultMethodOptions: {
          authorizationType: AuthorizationType.COGNITO,
          authorizer: adminAuthorizer
        }
      });
      adminResource.addResource('me').addMethod('GET', new LambdaIntegration(adminMeFunction));

      //#region News admin and the content site

      // Content for every app (News first), edited in the admin area and published as public files
      // at https://<env.content>, e.g. content.jayteewashington.com/news/guessium.json
      if (env.content) {
        const contentUrl = `https://${env.content}`;
        const newsApps = [ 'guessium' ];

        // Posts for every app: the app ("guessium") is the partition key, the post id the sort key
        const contentTable = new BaseDynamoDbTable(this, 'ContentTable', {
          tableName: `${DEPLOY_ENVIRONMENT}-jayteewashington-content`,
          partitionKey: { name: 'app', type: AttributeType.STRING },
          sortKey: { name: 'id', type: AttributeType.STRING },
          pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
          removalPolicy: RemovalPolicy.RETAIN
        });

        // Published files (news/<app>.json) and post pictures (news/images/...). Private: only
        // CloudFront can read it, and only the news Lambda (or a picture upload it allows) can write.
        const contentBucket = new Bucket(this, 'ContentBucket', {
          bucketName: `jayteewashington-${DEPLOY_ENVIRONMENT}-content`,
          blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
          encryption: BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          removalPolicy: RemovalPolicy.RETAIN,
          // The admin pages upload pictures straight to the bucket from the browser
          cors: [ {
            allowedOrigins: adminOrigins,
            allowedMethods: [ HttpMethods.POST ],
            allowedHeaders: [ '*' ]
          } ]
        });

        // HTTPS certificate for the content site, checked through the jayteewashington.com DNS zone
        const hostedZone = HostedZone.fromHostedZoneAttributes(this, 'SiteHostedZone', {
          hostedZoneId: HOSTED_ZONE_ID,
          zoneName: 'jayteewashington.com'
        });
        const contentCertificate = new Certificate(this, 'ContentCertificate', {
          domainName: env.content,
          validation: CertificateValidation.fromDns(hostedZone)
        });

        // Serves the bucket, cached at the edge. Files say how long to keep them: the news file a
        // minute, pictures a year (each has a unique name). Any site or app can read them (CORS *),
        // since it's all public content anyway.
        // CORS: any site may read, whatever request headers its browser adds. AWS's managed
        // SimpleCORS policy leaves the header out when a request carries any header outside the
        // CORS "simple" list, which Chrome's priority header (sent on every fetch) is.
        const contentCors = new ResponseHeadersPolicy(this, 'ContentCorsPolicy', {
          responseHeadersPolicyName: `${DEPLOY_ENVIRONMENT}-jayteewashington-content-cors`,
          comment: 'Public content: any origin may read it',
          corsBehavior: {
            accessControlAllowOrigins: [ '*' ],
            accessControlAllowHeaders: [ '*' ],
            accessControlAllowMethods: [ 'GET', 'HEAD', 'OPTIONS' ],
            accessControlAllowCredentials: false,
            originOverride: true
          }
        });

        const contentDistribution = new Distribution(this, 'ContentDistribution', {
          comment: `${DEPLOY_ENVIRONMENT} content for jayteewashington.com apps`,
          defaultBehavior: {
            origin: S3BucketOrigin.withOriginAccessControl(contentBucket),
            viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            cachePolicy: CachePolicy.CACHING_OPTIMIZED,
            responseHeadersPolicy: contentCors
          },
          domainNames: [ env.content ],
          certificate: contentCertificate
        });

        new ARecord(this, 'ContentARecord', {
          zone: hostedZone,
          recordName: env.content,
          target: RecordTarget.fromAlias(new CloudFrontTarget(contentDistribution))
        });

        const adminNewsFunction = new BaseLambda(this, 'jayteewashington-admin-news-lambda', {
          entry: 'src/lambda/adminnews.ts',
          name: `${DEPLOY_ENVIRONMENT}-jayteewashington-admin-news`,
          environment: {
            ALLOWED_ORIGINS: adminOrigins.join(','),
            ALLOWED_APPS: newsApps.join(','),
            TABLE_NAME: contentTable.tableName,
            BUCKET_NAME: contentBucket.bucketName,
            CONTENT_URL: contentUrl
          },
          // Bundle the AWS SDK and the HTML cleaner into the function rather than relying on the
          // copy in the Lambda runtime, which doesn't include the upload helper
          bundling: { externalModules: [] }
        });
        contentTable.grantReadWriteData(adminNewsFunction);
        contentBucket.grantPut(adminNewsFunction, 'news/*');

        const newsIntegration = new LambdaIntegration(adminNewsFunction);
        const newsResource = adminResource.addResource('news');
        newsResource.addMethod('GET', newsIntegration);
        newsResource.addMethod('POST', newsIntegration);
        const postResource = newsResource.addResource('{id}');
        postResource.addMethod('GET', newsIntegration);
        postResource.addMethod('PUT', newsIntegration);
        postResource.addMethod('DELETE', newsIntegration);
        adminResource.addResource('uploads').addMethod('POST', newsIntegration);

        // Every 15 minutes, republish each app's news so scheduled posts appear on time
        new Rule(this, 'NewsScheduledPublish', {
          ruleName: `${DEPLOY_ENVIRONMENT}-jayteewashington-news-publish`,
          description: 'Republishes news files so scheduled posts appear',
          schedule: Schedule.rate(Duration.minutes(15)),
          targets: [ new LambdaFunction(adminNewsFunction, { event: RuleTargetInput.fromObject({ action: 'publish-all' }) }) ]
        });

        new CfnOutput(this, 'ContentUrl', { value: contentUrl });
      }

      //#endregion

      // When the authorizer rejects a request (e.g. an expired sign-in), add CORS headers so the
      // site can read the 401 and send you to sign in again, instead of seeing a CORS error
      api.addGatewayResponse('AdminUnauthorized', {
        type: ResponseType.UNAUTHORIZED,
        responseHeaders: { 'Access-Control-Allow-Origin': `'${env.origin}'` }
      });

      // Values the Angular environment files need
      new CfnOutput(this, 'AdminUserPoolId', { value: adminUserPool.userPoolId });
      new CfnOutput(this, 'AdminClientId', { value: adminClient.userPoolClientId });
      new CfnOutput(this, 'AdminSignInUrl', { value: adminDomain.baseUrl() });
    }

    //#endregion
  }
}
